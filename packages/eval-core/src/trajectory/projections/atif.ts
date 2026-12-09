// Harbor ATIF (Agent Trajectory Interchange Format, RFC 0001 v1.6) projection.
//
// Converts an OMA Trajectory v1 envelope into a Harbor-compatible ATIF-v1.6
// trajectory (`harbor.models.trajectories.Trajectory`) with strict adherence to
// Harbor's Pydantic validation rules (model_config extra="forbid", sequential
// 1-based step_id, agent-only step fields, observation source_call_id pairing,
// ISO-8601 timestamps, and RFC 0001 token accounting).
//
// Pure function, no I/O. Lossy in one direction — OMA Trajectory v1 remains the
// canonical source of truth.

import type {
  AgentConfig,
  ContentBlock,
  StoredEvent,
} from "@open-managed-agents/api-types";
import type { Completion, Trajectory } from "../types.js";

export const ATIF_SCHEMA_VERSION = "ATIF-v1.6" as const;

export type AtifSchemaVersion = typeof ATIF_SCHEMA_VERSION;

export type AtifImageMediaType =
  | "image/jpeg"
  | "image/png"
  | "image/gif"
  | "image/webp";

export interface AtifImageSource {
  media_type: AtifImageMediaType;
  path: string;
}

export type AtifContentPart =
  | { type: "text"; text: string }
  | { type: "image"; source: AtifImageSource };

export interface AtifToolCall {
  tool_call_id: string;
  function_name: string;
  arguments: Record<string, unknown>;
}

export interface AtifSubagentTrajectoryRef {
  session_id?: string;
  trajectory_id?: string;
  trajectory_path?: string;
  extra?: Record<string, unknown>;
}

export interface AtifObservationResult {
  source_call_id?: string;
  content?: string | AtifContentPart[];
  subagent_trajectory_ref?: AtifSubagentTrajectoryRef[];
}

export interface AtifObservation {
  results: AtifObservationResult[];
}

export interface AtifMetrics {
  prompt_tokens?: number;
  completion_tokens?: number;
  cached_tokens?: number;
  cost_usd?: number;
  prompt_token_ids?: number[];
  completion_token_ids?: number[];
  logprobs?: number[];
  extra?: Record<string, unknown>;
}

export type AtifStepSource = "system" | "user" | "agent";

export interface AtifStep {
  step_id: number;
  timestamp?: string;
  source: AtifStepSource;
  model_name?: string;
  reasoning_effort?: string | number;
  message: string | AtifContentPart[];
  reasoning_content?: string;
  tool_calls?: AtifToolCall[];
  observation?: AtifObservation;
  metrics?: AtifMetrics;
  is_copied_context?: boolean;
  extra?: Record<string, unknown>;
}

export interface AtifToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface AtifAgent {
  name: string;
  version: string;
  model_name?: string;
  tool_definitions?: AtifToolDefinition[];
  extra?: Record<string, unknown>;
}

export interface AtifFinalMetrics {
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  total_cached_tokens?: number;
  total_cost_usd?: number;
  total_steps?: number;
  extra?: Record<string, unknown>;
}

export interface AtifTrajectory {
  schema_version: AtifSchemaVersion;
  session_id: string;
  agent: AtifAgent;
  steps: AtifStep[];
  notes?: string;
  final_metrics?: AtifFinalMetrics;
  continued_trajectory_ref?: string;
  extra?: Record<string, unknown>;
}

export interface AtifProjectionOptions {
  /** Override `agent.name` (defaults to agent_config.name / harness / "open-managed-agents"). */
  agentName?: string;
  /** Override `agent.version` (defaults to String(agent_config.version) or "1"). */
  agentVersion?: string;
  /** Emit `agent_config.system` as step 1 with `source: "system"`. Default: true. */
  includeSystemPrompt?: boolean;
  /** Optional root-level notes string. */
  notes?: string;
  /** Optional total monetary cost in USD when known by the caller. */
  totalCostUsd?: number;
}

const VALID_ATIF_IMAGE_TYPES = new Set<string>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

const ISO_8601_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function finiteNonNegNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/** Validate/normalize a timestamp to ISO-8601 accepted by Python `datetime.fromisoformat`. */
function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !ISO_8601_RE.test(trimmed)) return undefined;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return trimmed;
}

function eventTimestamp(e: StoredEvent, data: Record<string, unknown> | null): string | undefined {
  return (
    normalizeIsoTimestamp(data?.processed_at) ??
    normalizeIsoTimestamp(data?.processedAt) ??
    normalizeIsoTimestamp(e.ts)
  );
}

function parseEventData(e: StoredEvent): Record<string, unknown> | null {
  const raw = e?.data;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isPlainObject(raw) ? raw : null;
}

function extractModelId(model: unknown): string | undefined {
  if (typeof model === "string") return nonEmptyString(model);
  if (isPlainObject(model)) return nonEmptyString(model.id);
  return undefined;
}

function extractReasoningEffort(model: unknown): string | number | undefined {
  if (!isPlainObject(model)) return undefined;
  const effort = model.effort;
  if (typeof effort === "string" && effort.trim().length > 0) return effort.trim();
  if (typeof effort === "number" && Number.isFinite(effort)) return effort;
  if (isPlainObject(effort) && typeof effort.type === "string" && effort.type.trim().length > 0) {
    return effort.type.trim();
  }
  return undefined;
}

function extractToolDefinitions(agentConfig: AgentConfig | undefined): AtifToolDefinition[] | undefined {
  const tools = agentConfig?.tools;
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const defs: AtifToolDefinition[] = [];
  for (const tool of tools) {
    if (!isPlainObject(tool) || tool.type !== "custom") continue;
    const name = nonEmptyString(tool.name);
    if (!name) continue;
    const description = nonEmptyString(tool.description);
    const rawParams = tool.input_schema ?? tool.inputSchema;
    const parameters = isPlainObject(rawParams) ? rawParams : undefined;
    defs.push({
      type: "function",
      function: {
        name,
        ...(description !== undefined ? { description } : {}),
        ...(parameters !== undefined ? { parameters } : {}),
      },
    });
  }
  return defs.length > 0 ? defs : undefined;
}

function normalizeArguments(raw: unknown): Record<string, unknown> {
  if (isPlainObject(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      /* fall through */
    }
    return raw.length > 0 ? { _raw: raw } : {};
  }
  if (raw === undefined || raw === null) return {};
  return { _raw: raw };
}

function describeNonUrlImage(block: Record<string, unknown>): string {
  const source = isPlainObject(block.source) ? block.source : undefined;
  const mediaType = nonEmptyString(source?.media_type) ?? "unknown";
  const sourceType = nonEmptyString(source?.type);
  const fileId = nonEmptyString(source?.file_id);
  const url = nonEmptyString(source?.url);
  if (fileId) return `[image: ${mediaType} file_id=${fileId}]`;
  if (url) return `[image: ${mediaType} url=${url}]`;
  if (sourceType) return `[image: ${mediaType} (${sourceType})]`;
  return `[image: ${mediaType}]`;
}

function describeDocument(block: Record<string, unknown>): string {
  const source = isPlainObject(block.source) ? block.source : undefined;
  const title = nonEmptyString(block.title);
  if (source?.type === "text" && typeof source.data === "string") {
    return title ? `[document: ${title}]\n${source.data}` : source.data;
  }
  const mediaType = nonEmptyString(source?.media_type) ?? "unknown";
  const parts = [`document: ${mediaType}`];
  if (title) parts.push(`title=${JSON.stringify(title)}`);
  const fileId = nonEmptyString(source?.file_id);
  const url = nonEmptyString(source?.url);
  if (fileId) parts.push(`file_id=${fileId}`);
  else if (url) parts.push(`url=${url}`);
  return `[${parts.join(" ")}]`;
}

function contentToAtif(raw: unknown): string | AtifContentPart[] {
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return "";
  if (!Array.isArray(raw)) {
    try {
      return JSON.stringify(raw);
    } catch {
      return String(raw);
    }
  }

  const parts: AtifContentPart[] = [];
  let hasImage = false;

  for (const item of raw) {
    if (typeof item === "string") {
      parts.push({ type: "text", text: item });
      continue;
    }
    if (!isPlainObject(item)) continue;
    const type = item.type;
    if (type === "text") {
      parts.push({ type: "text", text: typeof item.text === "string" ? item.text : "" });
    } else if (type === "image") {
      const source = isPlainObject(item.source) ? item.source : undefined;
      const mediaType = nonEmptyString(source?.media_type);
      const url = nonEmptyString(source?.url);
      if (
        source?.type === "url" &&
        url !== undefined &&
        mediaType !== undefined &&
        VALID_ATIF_IMAGE_TYPES.has(mediaType)
      ) {
        hasImage = true;
        parts.push({
          type: "image",
          source: {
            media_type: mediaType as AtifImageMediaType,
            path: url,
          },
        });
      } else {
        parts.push({ type: "text", text: describeNonUrlImage(item) });
      }
    } else if (type === "document") {
      parts.push({ type: "text", text: describeDocument(item) });
    } else {
      try {
        parts.push({ type: "text", text: JSON.stringify(item) });
      } catch {
        /* ignore unserializable block */
      }
    }
  }

  if (hasImage) return parts;
  if (parts.length === 0) return "";
  return parts
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("\n");
}

function mergeMessages(
  existing: string | AtifContentPart[],
  incoming: string | AtifContentPart[],
): string | AtifContentPart[] {
  if (typeof existing === "string" && typeof incoming === "string") {
    if (existing.length === 0) return incoming;
    if (incoming.length === 0) return existing;
    return `${existing}\n\n${incoming}`;
  }
  const left: AtifContentPart[] =
    typeof existing === "string"
      ? (existing.length > 0 ? [{ type: "text", text: existing }] : [])
      : existing;
  const right: AtifContentPart[] =
    typeof incoming === "string"
      ? (incoming.length > 0 ? [{ type: "text", text: incoming }] : [])
      : incoming;
  return [...left, ...right];
}

interface DraftStep {
  source: AtifStepSource;
  timestamp?: string;
  modelName?: string;
  reasoningEffort?: string | number;
  message: string | AtifContentPart[];
  reasoningParts: string[];
  toolCalls: AtifToolCall[];
  toolCallIds: Set<string>;
  toolCallMeta: Record<string, { type: "builtin" | "mcp" | "custom"; mcp_server_name?: string }>;
  observationResults: AtifObservationResult[];
  toolErrorCallIds: string[];
  metrics?: AtifMetrics;
  hasModelEnd: boolean;
  hasObservation: boolean;
  spanStartId?: string;
  extra?: Record<string, unknown>;
}

function createDraftAgentStep(
  timestamp: string | undefined,
  modelName: string | undefined,
  reasoningEffort: string | number | undefined,
  spanStartId?: string,
): DraftStep {
  return {
    source: "agent",
    timestamp,
    modelName,
    reasoningEffort,
    message: "",
    reasoningParts: [],
    toolCalls: [],
    toolCallIds: new Set(),
    toolCallMeta: {},
    observationResults: [],
    toolErrorCallIds: [],
    hasModelEnd: false,
    hasObservation: false,
    spanStartId,
  };
}

function buildStepMetrics(
  data: Record<string, unknown>,
  completion?: Completion,
): { metrics: AtifMetrics; cacheCreationTokens: number } | null {
  const usage = isPlainObject(data.model_usage)
    ? data.model_usage
    : isPlainObject(data.modelUsage)
      ? data.modelUsage
      : null;

  const hasUsage = usage !== null;
  const input = hasUsage ? nonNegInt(usage.input_tokens ?? usage.inputTokens) : 0;
  const output = hasUsage ? nonNegInt(usage.output_tokens ?? usage.outputTokens) : 0;
  const cacheRead = hasUsage
    ? nonNegInt(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens)
    : 0;
  const cacheCreation = hasUsage
    ? nonNegInt(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens)
    : 0;

  const extra: Record<string, unknown> = {};
  if (cacheCreation > 0) extra.cache_creation_input_tokens = cacheCreation;
  const finishReason = nonEmptyString(data.finish_reason ?? data.finishReason);
  if (finishReason !== undefined) extra.finish_reason = finishReason;
  const providerResponseId = nonEmptyString(data.provider_response_id ?? data.providerResponseId);
  if (providerResponseId !== undefined) extra.provider_response_id = providerResponseId;
  if (data.is_error === true || data.isError === true) {
    extra.is_error = true;
    const errMsg = nonEmptyString(data.error_message ?? data.errorMessage);
    if (errMsg !== undefined) extra.error_message = errMsg;
  }

  const costUsd = finiteNonNegNumber(data.cost_usd);
  const promptTokenIds = Array.isArray(completion?.prompt_ids) ? completion.prompt_ids : undefined;
  const completionTokenIds = Array.isArray(completion?.response_ids)
    ? completion.response_ids
    : undefined;
  const logprobs = Array.isArray(completion?.logprobs) ? completion.logprobs : undefined;

  if (
    !hasUsage &&
    costUsd === undefined &&
    promptTokenIds === undefined &&
    completionTokenIds === undefined &&
    logprobs === undefined &&
    Object.keys(extra).length === 0
  ) {
    return null;
  }

  // RFC 0001 v1.2+ and Harbor's Claude Code converter:
  // prompt_tokens includes ALL input tokens (non-cached + cache read + cache creation),
  // and cached_tokens is the cache-hit subset (cache_read_input_tokens).
  const metrics: AtifMetrics = {
    ...(hasUsage
      ? {
          prompt_tokens: input + cacheRead + cacheCreation,
          completion_tokens: output,
          cached_tokens: cacheRead,
        }
      : {}),
    ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
    ...(promptTokenIds !== undefined ? { prompt_token_ids: promptTokenIds } : {}),
    ...(completionTokenIds !== undefined ? { completion_token_ids: completionTokenIds } : {}),
    ...(logprobs !== undefined ? { logprobs } : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };

  return { metrics, cacheCreationTokens: cacheCreation };
}

function finalizeDraftStep(draft: DraftStep, stepId: number): AtifStep {
  const extra: Record<string, unknown> = { ...(draft.extra ?? {}) };
  if (draft.source === "agent") {
    const specialTools = Object.fromEntries(
      Object.entries(draft.toolCallMeta).filter(([, meta]) => meta.type !== "builtin"),
    );
    if (Object.keys(specialTools).length > 0) {
      extra.oma_tool_calls = specialTools;
    }
    if (draft.toolErrorCallIds.length > 0) {
      extra.oma_tool_error_call_ids = draft.toolErrorCallIds;
    }
  }

  const reasoningContent =
    draft.source === "agent"
      ? draft.reasoningParts.filter((part) => part.trim().length > 0).join("\n\n")
      : "";

  const step: AtifStep = {
    step_id: stepId,
    ...(draft.timestamp !== undefined ? { timestamp: draft.timestamp } : {}),
    source: draft.source,
    ...(draft.source === "agent" && draft.modelName !== undefined
      ? { model_name: draft.modelName }
      : {}),
    ...(draft.source === "agent" && draft.reasoningEffort !== undefined
      ? { reasoning_effort: draft.reasoningEffort }
      : {}),
    message: draft.message,
    ...(draft.source === "agent" && reasoningContent.length > 0
      ? { reasoning_content: reasoningContent }
      : {}),
    ...(draft.source === "agent" && draft.toolCalls.length > 0
      ? { tool_calls: draft.toolCalls }
      : {}),
    ...(draft.observationResults.length > 0
      ? { observation: { results: draft.observationResults } }
      : {}),
    ...(draft.source === "agent" && draft.metrics !== undefined
      ? { metrics: draft.metrics }
      : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };

  return step;
}

/**
 * Project an OMA Trajectory v1 envelope into a Harbor ATIF-v1.6 trajectory.
 */
export function projectToAtif(
  trajectory: Trajectory,
  options: AtifProjectionOptions = {},
): AtifTrajectory {
  const agentConfig = isPlainObject(trajectory.agent_config)
    ? (trajectory.agent_config as AgentConfig)
    : undefined;
  const defaultModelName =
    nonEmptyString(trajectory.model?.id) ?? extractModelId(agentConfig?.model);
  const defaultReasoningEffort = extractReasoningEffort(agentConfig?.model);
  const startedAt = normalizeIsoTimestamp(trajectory.started_at);

  const agentName =
    nonEmptyString(options.agentName) ??
    nonEmptyString(agentConfig?.name) ??
    nonEmptyString(agentConfig?.harness) ??
    "open-managed-agents";
  const agentVersion =
    nonEmptyString(options.agentVersion) ??
    (agentConfig?.version !== undefined && agentConfig?.version !== null
      ? String(agentConfig.version)
      : "1");

  const toolDefinitions = extractToolDefinitions(agentConfig);
  const agentExtra: Record<string, unknown> = {};
  if (nonEmptyString(agentConfig?.id)) agentExtra.agent_id = agentConfig!.id;
  if (nonEmptyString(agentConfig?.harness)) agentExtra.harness = agentConfig!.harness;
  if (nonEmptyString(trajectory.model?.provider)) {
    agentExtra.provider = trajectory.model.provider;
  }

  const agent: AtifAgent = {
    name: agentName,
    version: agentVersion,
    ...(defaultModelName !== undefined ? { model_name: defaultModelName } : {}),
    ...(toolDefinitions !== undefined ? { tool_definitions: toolDefinitions } : {}),
    ...(Object.keys(agentExtra).length > 0 ? { extra: agentExtra } : {}),
  };

  const events: StoredEvent[] = Array.isArray(trajectory.events) ? trajectory.events : [];

  // Pre-scan canonical tool result IDs so worker-published `user.tool_result`
  // never duplicates a materialized `agent.tool_result` / `agent.mcp_tool_result`.
  const canonicalResultIds = new Set<string>();
  for (const e of events) {
    if (e?.type !== "agent.tool_result" && e?.type !== "agent.mcp_tool_result") continue;
    const data = parseEventData(e);
    if (!data) continue;
    const id =
      e.type === "agent.mcp_tool_result"
        ? nonEmptyString(data.mcp_tool_use_id ?? data.mcpToolUseId)
        : nonEmptyString(data.tool_use_id ?? data.toolUseId);
    if (id) canonicalResultIds.add(id);
  }

  // Index optional RL completions by span_id and turn_index.
  const completionsBySpan = new Map<string, Completion>();
  const completionsByTurn = new Map<number, Completion>();
  if (Array.isArray(trajectory.completions)) {
    for (const comp of trajectory.completions) {
      if (comp.span_id) completionsBySpan.set(comp.span_id, comp);
      if (typeof comp.turn_index === "number") completionsByTurn.set(comp.turn_index, comp);
    }
  }

  const drafts: DraftStep[] = [];
  if (options.includeSystemPrompt !== false) {
    const systemPrompt = nonEmptyString(agentConfig?.system);
    if (systemPrompt !== undefined) {
      drafts.push({
        source: "system",
        timestamp: startedAt,
        message: systemPrompt,
        reasoningParts: [],
        toolCalls: [],
        toolCallIds: new Set(),
        toolCallMeta: {},
        observationResults: [],
        toolErrorCallIds: [],
        hasModelEnd: false,
        hasObservation: false,
      });
    }
  }

  let currentAgent: DraftStep | null = null;
  let pendingSpan: { id?: string; model?: string; timestamp?: string } | null = null;
  const stepByToolCallId = new Map<string, DraftStep>();
  const subagentThreads: Array<{
    session_thread_id: string;
    agent_id?: string;
    agent_name?: string;
  }> = [];
  const seenThreadIds = new Set<string>();
  const sessionErrors: unknown[] = [];

  let agentStepCounter = 0;
  let totalCacheCreationTokens = 0;

  const getOpenAgent = (): DraftStep | null => currentAgent;

  const flushAgent = (): void => {
    if (currentAgent === null) return;
    drafts.push(currentAgent);
    currentAgent = null;
  };

  const ensureOpenAgent = (
    ts: string | undefined,
    data: Record<string, unknown>,
  ): DraftStep => {
    if (currentAgent !== null && (currentAgent.hasModelEnd || currentAgent.hasObservation)) {
      flushAgent();
    }
    if (currentAgent === null) {
      const modelName = pendingSpan?.model ?? defaultModelName;
      currentAgent = createDraftAgentStep(
        pendingSpan?.timestamp ?? ts,
        modelName,
        defaultReasoningEffort,
        pendingSpan?.id,
      );
      pendingSpan = null;
      const threadId = nonEmptyString(data.session_thread_id ?? data.sessionThreadId);
      if (threadId && threadId !== "sthr_primary") {
        currentAgent.extra = { ...(currentAgent.extra ?? {}), session_thread_id: threadId };
      }
    } else if (currentAgent.timestamp === undefined && ts !== undefined) {
      currentAgent.timestamp = ts;
    }
    return currentAgent;
  };

  for (let idx = 0; idx < events.length; idx++) {
    const e = events[idx];
    if (!e || typeof e.type !== "string") continue;
    const data = parseEventData(e);
    if (!data) continue;
    const ts = eventTimestamp(e, data);

    switch (e.type) {
      case "user.message": {
        flushAgent();
        pendingSpan = null;
        const message = contentToAtif(data.content as ContentBlock[] | string | undefined);
        const stepExtra: Record<string, unknown> = {};
        if (isPlainObject(data.metadata) && Object.keys(data.metadata).length > 0) {
          stepExtra.metadata = data.metadata;
        }
        drafts.push({
          source: "user",
          timestamp: ts,
          message,
          reasoningParts: [],
          toolCalls: [],
          toolCallIds: new Set(),
          toolCallMeta: {},
          observationResults: [],
          toolErrorCallIds: [],
          hasModelEnd: false,
          hasObservation: false,
          ...(Object.keys(stepExtra).length > 0 ? { extra: stepExtra } : {}),
        });
        break;
      }

      case "span.model_request_start": {
        if (currentAgent !== null) {
          flushAgent();
        }
        pendingSpan = {
          id: nonEmptyString(data.id),
          model: nonEmptyString(data.model),
          timestamp: ts,
        };
        break;
      }

      case "agent.thinking": {
        const text = typeof data.text === "string" ? data.text : "";
        if (text.trim().length === 0) break;
        const step = ensureOpenAgent(ts, data);
        step.reasoningParts.push(text);
        break;
      }

      case "agent.message": {
        const step = ensureOpenAgent(ts, data);
        const incoming = contentToAtif(data.content as ContentBlock[] | string | undefined);
        step.message = mergeMessages(step.message, incoming);
        break;
      }

      case "agent.tool_use":
      case "agent.mcp_tool_use":
      case "agent.custom_tool_use": {
        const step = ensureOpenAgent(ts, data);
        const rawId = nonEmptyString(data.id);
        const callId = rawId ?? `call_seq_${e.seq ?? idx + 1}`;
        const mcpServerName =
          e.type === "agent.mcp_tool_use"
            ? nonEmptyString(data.mcp_server_name ?? data.mcpServerName)
            : undefined;
        const fnName =
          nonEmptyString(data.name) ??
          (mcpServerName ? `mcp_${mcpServerName}` : "unknown_tool");
        const args = normalizeArguments(data.input);

        step.toolCalls.push({
          tool_call_id: callId,
          function_name: fnName,
          arguments: args,
        });
        step.toolCallIds.add(callId);
        step.toolCallMeta[callId] = {
          type:
            e.type === "agent.mcp_tool_use"
              ? "mcp"
              : e.type === "agent.custom_tool_use"
                ? "custom"
                : "builtin",
          ...(mcpServerName !== undefined ? { mcp_server_name: mcpServerName } : {}),
        };
        stepByToolCallId.set(callId, step);
        break;
      }

      case "agent.tool_result":
      case "agent.mcp_tool_result":
      case "user.custom_tool_result":
      case "user.tool_result": {
        const callId =
          e.type === "agent.mcp_tool_result"
            ? nonEmptyString(data.mcp_tool_use_id ?? data.mcpToolUseId)
            : e.type === "user.custom_tool_result"
              ? nonEmptyString(data.custom_tool_use_id ?? data.customToolUseId)
              : nonEmptyString(data.tool_use_id ?? data.toolUseId);

        if (e.type === "user.tool_result" && callId && canonicalResultIds.has(callId)) {
          break;
        }

        const content = contentToAtif(data.content);
        const isError = data.is_error === true || data.isError === true;
        const ownerStep = callId ? stepByToolCallId.get(callId) : undefined;

        if (ownerStep !== undefined && callId !== undefined) {
          if (ownerStep.observationResults.some((r) => r.source_call_id === callId)) {
            break;
          }
          ownerStep.observationResults.push({
            source_call_id: callId,
            content,
          });
          if (isError) ownerStep.toolErrorCallIds.push(callId);
          ownerStep.hasObservation = true;
        } else {
          // Orphaned tool result — emit a system observation WITHOUT source_call_id
          // so Harbor's validate_tool_call_references validator always passes.
          flushAgent();
          drafts.push({
            source: "system",
            timestamp: ts,
            message: "",
            reasoningParts: [],
            toolCalls: [],
            toolCallIds: new Set(),
            toolCallMeta: {},
            observationResults: [{ content }],
            toolErrorCallIds: [],
            hasModelEnd: false,
            hasObservation: true,
            extra: {
              oma_orphaned_tool_result: true,
              ...(callId !== undefined ? { oma_orphaned_source_call_id: callId } : {}),
              ...(isError ? { is_error: true } : {}),
            },
          });
        }
        break;
      }

      case "span.model_request_end": {
        const spanStartId = nonEmptyString(
          data.model_request_start_id ?? data.modelRequestStartId,
        );
        const spanModel = nonEmptyString(data.model);

        // Locate the target agent step: prefer current open step (without metrics),
        // else the most recent agent step if no user/system step intervened.
        const openAgent = getOpenAgent();
        let target: DraftStep | null = null;
        if (openAgent !== null && !openAgent.hasModelEnd) {
          target = openAgent;
        } else {
          const lastDraft = drafts[drafts.length - 1];
          if (openAgent === null && lastDraft?.source === "agent" && !lastDraft.hasModelEnd) {
            target = lastDraft;
          }
        }

        const matchedCompletion =
          (spanStartId ? completionsBySpan.get(spanStartId) : undefined) ??
          (target?.spanStartId ? completionsBySpan.get(target.spanStartId) : undefined) ??
          completionsByTurn.get(agentStepCounter);

        const built = buildStepMetrics(data, matchedCompletion);

        if (target !== null) {
          if (spanModel !== undefined) target.modelName = spanModel;
          if (built !== null) {
            target.metrics = built.metrics;
            totalCacheCreationTokens += built.cacheCreationTokens;
          }
          target.hasModelEnd = true;
          agentStepCounter++;
        } else if (built !== null) {
          // Empty or error-only model request with metrics: preserve as an agent step
          // so token accounting stays lossless.
          flushAgent();
          const emptyAgent = createDraftAgentStep(
            pendingSpan?.timestamp ?? ts,
            spanModel ?? pendingSpan?.model ?? defaultModelName,
            defaultReasoningEffort,
            spanStartId ?? pendingSpan?.id,
          );
          emptyAgent.metrics = built.metrics;
          emptyAgent.hasModelEnd = true;
          totalCacheCreationTokens += built.cacheCreationTokens;
          pendingSpan = null;
          drafts.push(emptyAgent);
          agentStepCounter++;
        }
        break;
      }

      case "agent.thread_context_compacted": {
        flushAgent();
        pendingSpan = null;
        const summaryMsg = Array.isArray(data.summary) && data.summary.length > 0
          ? contentToAtif(data.summary)
          : "Context compacted.";
        const compactExtra: Record<string, unknown> = {
          oma_event_type: "agent.thread_context_compacted",
        };
        if (typeof data.original_message_count === "number") {
          compactExtra.original_message_count = data.original_message_count;
        }
        if (typeof data.compacted_message_count === "number") {
          compactExtra.compacted_message_count = data.compacted_message_count;
        }
        if (nonEmptyString(data.trigger)) compactExtra.trigger = data.trigger;
        if (typeof data.pre_tokens === "number") compactExtra.pre_tokens = data.pre_tokens;

        drafts.push({
          source: "system",
          timestamp: ts,
          message: summaryMsg,
          reasoningParts: [],
          toolCalls: [],
          toolCallIds: new Set(),
          toolCallMeta: {},
          observationResults: [],
          toolErrorCallIds: [],
          hasModelEnd: false,
          hasObservation: false,
          extra: compactExtra,
        });
        break;
      }

      case "session.thread_created": {
        const tid = nonEmptyString(data.session_thread_id ?? data.sessionThreadId);
        if (tid && !seenThreadIds.has(tid)) {
          seenThreadIds.add(tid);
          subagentThreads.push({
            session_thread_id: tid,
            ...(nonEmptyString(data.agent_id ?? data.agentId)
              ? { agent_id: nonEmptyString(data.agent_id ?? data.agentId) }
              : {}),
            ...(nonEmptyString(data.agent_name ?? data.agentName)
              ? { agent_name: nonEmptyString(data.agent_name ?? data.agentName) }
              : {}),
          });
        }
        break;
      }

      case "agent.thread_message":
      case "agent.thread_message_sent": {
        flushAgent();
        const tid = nonEmptyString(
          data.session_thread_id ??
            data.sessionThreadId ??
            data.to_session_thread_id ??
            data.toSessionThreadId,
        );
        const content = contentToAtif(data.content);
        const step = createDraftAgentStep(ts, defaultModelName, defaultReasoningEffort);
        step.message = content;
        step.extra = {
          oma_event_type: e.type,
          ...(tid ? { session_thread_id: tid } : {}),
          ...(nonEmptyString(data.to_agent_name ?? data.toAgentName)
            ? { to_agent_name: nonEmptyString(data.to_agent_name ?? data.toAgentName) }
            : {}),
        };
        drafts.push(step);
        break;
      }

      case "agent.thread_message_received": {
        flushAgent();
        const tid = nonEmptyString(data.from_session_thread_id ?? data.fromSessionThreadId);
        const content = contentToAtif(data.content);
        drafts.push({
          source: "system",
          timestamp: ts,
          message: content,
          reasoningParts: [],
          toolCalls: [],
          toolCallIds: new Set(),
          toolCallMeta: {},
          observationResults: [],
          toolErrorCallIds: [],
          hasModelEnd: false,
          hasObservation: false,
          extra: {
            oma_event_type: e.type,
            ...(tid ? { from_session_thread_id: tid } : {}),
            ...(nonEmptyString(data.from_agent_name ?? data.fromAgentName)
              ? { from_agent_name: nonEmptyString(data.from_agent_name ?? data.fromAgentName) }
              : {}),
          },
        });
        break;
      }

      case "session.error": {
        sessionErrors.push(data.error ?? data);
        break;
      }

      // Lifecycle, streaming chunks, and auxiliary events do not emit ATIF steps.
      default:
        break;
    }
  }

  flushAgent();

  // Harbor's ATIF Trajectory schema enforces `steps: min_length=1`. If the source
  // trajectory had no conversational events and no system prompt, emit a single
  // placeholder system step and document it in `notes`.
  let fallbackNote: string | undefined;
  if (drafts.length === 0) {
    drafts.push({
      source: "system",
      timestamp: startedAt,
      message: "",
      reasoningParts: [],
      toolCalls: [],
      toolCallIds: new Set(),
      toolCallMeta: {},
      observationResults: [],
      toolErrorCallIds: [],
      hasModelEnd: false,
      hasObservation: false,
      extra: { oma_empty_trajectory: true },
    });
    fallbackNote =
      "Source OMA trajectory contained no conversational events; emitted an empty system step to satisfy ATIF steps min_length=1.";
  }

  const steps: AtifStep[] = drafts.map((draft, index) => finalizeDraftStep(draft, index + 1));

  // Aggregate final_metrics across step metrics, falling back to trajectory.summary.token_usage.
  let stepPromptSum = 0;
  let stepCompletionSum = 0;
  let stepCachedSum = 0;
  let stepCostSum = 0;
  let hasStepTokens = false;
  let hasStepCost = false;

  for (const step of steps) {
    if (!step.metrics) continue;
    if (
      step.metrics.prompt_tokens !== undefined ||
      step.metrics.completion_tokens !== undefined ||
      step.metrics.cached_tokens !== undefined
    ) {
      hasStepTokens = true;
      stepPromptSum += step.metrics.prompt_tokens ?? 0;
      stepCompletionSum += step.metrics.completion_tokens ?? 0;
      stepCachedSum += step.metrics.cached_tokens ?? 0;
    }
    if (step.metrics.cost_usd !== undefined) {
      hasStepCost = true;
      stepCostSum += step.metrics.cost_usd;
    }
  }

  const summary = isPlainObject(trajectory.summary) ? trajectory.summary : undefined;
  const summaryUsage = isPlainObject(summary?.token_usage) ? summary.token_usage : undefined;
  const hasSummaryTokens = summaryUsage !== undefined;

  const summaryIn = hasSummaryTokens ? nonNegInt(summaryUsage.input_tokens) : 0;
  const summaryOut = hasSummaryTokens ? nonNegInt(summaryUsage.output_tokens) : 0;
  const summaryCacheRead = hasSummaryTokens
    ? nonNegInt(summaryUsage.cache_read_input_tokens)
    : 0;
  const summaryCacheCreate = hasSummaryTokens
    ? nonNegInt(summaryUsage.cache_creation_input_tokens)
    : 0;
  const summaryPromptTotal = summaryIn + summaryCacheRead + summaryCacheCreate;

  const totalCacheCreation = Math.max(totalCacheCreationTokens, summaryCacheCreate);
  const totalCostUsd =
    finiteNonNegNumber(options.totalCostUsd) ?? (hasStepCost ? stepCostSum : undefined);

  const finalMetricsExtra: Record<string, unknown> = {};
  if (totalCacheCreation > 0) {
    finalMetricsExtra.total_cache_creation_input_tokens = totalCacheCreation;
  }
  if (typeof summary?.duration_ms === "number" && Number.isFinite(summary.duration_ms)) {
    finalMetricsExtra.duration_ms = summary.duration_ms;
  }
  if (typeof summary?.num_tool_calls === "number" && Number.isFinite(summary.num_tool_calls)) {
    finalMetricsExtra.num_tool_calls = summary.num_tool_calls;
  }
  if (typeof summary?.num_tool_errors === "number" && Number.isFinite(summary.num_tool_errors)) {
    finalMetricsExtra.num_tool_errors = summary.num_tool_errors;
  }
  if (typeof summary?.num_threads === "number" && Number.isFinite(summary.num_threads)) {
    finalMetricsExtra.num_threads = summary.num_threads;
  }

  const totalCachedTokens = Math.max(stepCachedSum, summaryCacheRead);
  const totalPromptTokens = Math.max(stepPromptSum, summaryPromptTotal, totalCachedTokens);
  const totalCompletionTokens = Math.max(stepCompletionSum, summaryOut);

  const finalMetrics: AtifFinalMetrics = {
    ...(hasStepTokens || hasSummaryTokens
      ? {
          total_prompt_tokens: totalPromptTokens,
          total_completion_tokens: totalCompletionTokens,
          total_cached_tokens: totalCachedTokens,
        }
      : {}),
    ...(totalCostUsd !== undefined ? { total_cost_usd: totalCostUsd } : {}),
    total_steps: steps.length,
    ...(Object.keys(finalMetricsExtra).length > 0 ? { extra: finalMetricsExtra } : {}),
  };

  const rootExtra: Record<string, unknown> = {};
  if (nonEmptyString(trajectory.schema_version)) {
    rootExtra.oma_schema_version = trajectory.schema_version;
  }
  if (nonEmptyString(trajectory.trajectory_id)) {
    rootExtra.oma_trajectory_id = trajectory.trajectory_id;
  }
  if (nonEmptyString(trajectory.outcome)) rootExtra.outcome = trajectory.outcome;
  if (startedAt !== undefined) rootExtra.started_at = startedAt;
  const endedAt = normalizeIsoTimestamp(trajectory.ended_at);
  if (endedAt !== undefined) rootExtra.ended_at = endedAt;
  if (nonEmptyString(trajectory.task_id)) rootExtra.task_id = trajectory.task_id;
  if (nonEmptyString(trajectory.group_id)) rootExtra.group_id = trajectory.group_id;
  if (trajectory.reward !== undefined) rootExtra.reward = trajectory.reward;
  if (isPlainObject(trajectory.environment_config) && nonEmptyString(trajectory.environment_config.id)) {
    rootExtra.environment_id = trajectory.environment_config.id;
  }
  if (subagentThreads.length > 0) rootExtra.subagent_threads = subagentThreads;
  if (sessionErrors.length > 0) rootExtra.errors = sessionErrors;

  const combinedNotes = [nonEmptyString(options.notes), fallbackNote]
    .filter((note): note is string => note !== undefined)
    .join("\n");

  const sessionId =
    nonEmptyString(trajectory.session_id) ??
    nonEmptyString(trajectory.trajectory_id) ??
    "unknown";

  return {
    schema_version: ATIF_SCHEMA_VERSION,
    session_id: sessionId,
    agent,
    steps,
    ...(combinedNotes.length > 0 ? { notes: combinedNotes } : {}),
    final_metrics: finalMetrics,
    ...(Object.keys(rootExtra).length > 0 ? { extra: rootExtra } : {}),
  };
}

/** Alias matching `toAnthropicMessages` naming convention. */
export const toAtifTrajectory = projectToAtif;
