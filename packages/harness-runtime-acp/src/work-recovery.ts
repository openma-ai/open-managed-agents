import {
  PI_UNKNOWN_MODEL_CONTEXT_WINDOW,
  PI_UNKNOWN_MODEL_MAX_TOKENS,
  PiSummaryCompactionPolicy,
  createPiRecoverySummarizer,
  findPiCatalogModel,
  resolveCompactionSummaryInstructions,
  resolveCompactionTriggerInputTokens,
  type AcpCompactionBoundaryPayload,
  type AcpCompactionPersistenceResult,
  type AcpRecoverySummarizer,
  type RecoverAcpContextResult,
} from "@open-managed-agents/agent-harness";
import { resolveProtocolEndpointsFromModelCard } from "@open-managed-agents/harness-inference-adapters";
import type { ManagedAcpExecutionChannels } from "@open-managed-agents/shared/acp-execution-channels-rpc";
import type { ManagedHarnessRecoveryReason, ManagedRuntimeEventWire } from "@openma/common/managed-runtime";

type PiRecoveryModel = Parameters<typeof createPiRecoverySummarizer>[0]["model"];
type PiRecoveryModels = Parameters<typeof createPiRecoverySummarizer>[0]["models"];
type PiRecoveryCompleteSimple = PiRecoveryModels["completeSimple"];
type PiRecoveryAssistantMessage = Awaited<ReturnType<PiRecoveryCompleteSimple>>;

export interface WorkRecoveryAgentInput {
  readonly model: Readonly<Record<string, unknown>> & { readonly id: string };
  readonly context_management?: Readonly<Record<string, unknown>>;
  readonly model_settings?: Readonly<Record<string, unknown>>;
  readonly _oma?: Readonly<Record<string, unknown>>;
}

export interface WorkRecoveryBudgetInput {
  agent: WorkRecoveryAgentInput;
  channels: ManagedAcpExecutionChannels | null;
  metadata?: Record<string, unknown>;
  recovery?: {
    maxTokens?: number;
    maxCharacters?: number;
  };
}

/**
 * Align the Work recovery context budget with the actual model context where
 * available (model card pi_config -> pi-ai catalog -> conservative floor),
 * respecting agent compaction triggers and any explicit caller override.
 */
export function resolveWorkRecoveryBudget(
  input: WorkRecoveryBudgetInput,
): { budgetTokens: number; maxCharacters?: number } {
  const modelId = input.channels?.hostedInference.model.wireModel ?? input.agent.model.id;
  const catalog = findPiCatalogModel(modelId);
  const contextWindow = input.channels?.hostedInference.model.contextWindow
    ?? catalog?.contextWindow
    ?? PI_UNKNOWN_MODEL_CONTEXT_WINDOW;
  const agentMaxTokens = typeof input.agent.model.max_tokens === "number"
    && Number.isFinite(input.agent.model.max_tokens)
    && input.agent.model.max_tokens > 0
    ? input.agent.model.max_tokens
    : undefined;
  const maxTokens = agentMaxTokens
    ?? input.channels?.hostedInference.model.maxTokens
    ?? catalog?.maxTokens
    ?? PI_UNKNOWN_MODEL_MAX_TOKENS;

  const modelMeta = {
    id: modelId,
    name: modelId,
    api: "anthropic-messages",
    provider: input.channels?.hostedInference.model.providerId ?? "anthropic",
    baseUrl: "",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
  } as PiRecoveryModel;

  const resolvedTrigger = Math.max(
    1,
    Math.floor(resolveCompactionTriggerInputTokens(modelMeta, input.agent, input.metadata)),
  );
  const explicitMaxTokens = input.recovery?.maxTokens;
  const budgetTokens = explicitMaxTokens !== undefined
    && Number.isFinite(explicitMaxTokens)
    && explicitMaxTokens > 0
    ? Math.min(resolvedTrigger, Math.floor(explicitMaxTokens))
    : resolvedTrigger;
  return {
    budgetTokens: Math.max(1, budgetTokens),
    ...(input.recovery?.maxCharacters === undefined ? {} : { maxCharacters: input.recovery.maxCharacters }),
  };
}

/**
 * Host-owned compaction summarizer backed by the existing metered Work
 * inference proxy and PiSummaryCompactionPolicy. Keeps model credentials and
 * usage metering inside the control-plane gateway with zero second execution loop.
 */
export function createWorkGatewayRecoverySummarizer(options: {
  sessionId: string;
  channels: ManagedAcpExecutionChannels | null;
  agent: WorkRecoveryAgentInput;
  metadata?: Record<string, unknown>;
  fetch?: typeof globalThis.fetch;
}): AcpRecoverySummarizer | undefined {
  const inference = options.channels?.hostedInference;
  if (!inference?.sessionsToken.startsWith("oma_sbx_") || !inference.model.wireModel) {
    return undefined;
  }
  let endpoints: ReturnType<typeof resolveProtocolEndpointsFromModelCard>;
  try {
    endpoints = resolveProtocolEndpointsFromModelCard(inference.model);
  } catch {
    return undefined;
  }
  const endpoint = endpoints.find((entry) => entry.protocol === "anthropic-messages")
    ?? endpoints.find((entry) => entry.protocol === "openai-responses")
    ?? endpoints[0];
  if (!endpoint) return undefined;
  if (!/^[a-zA-Z0-9/_-]+$/u.test(endpoint.proxyPathSegment) || endpoint.proxyPathSegment.includes("..")) {
    return undefined;
  }
  let base: URL;
  try {
    base = new URL(inference.gatewayBaseUrl);
  } catch {
    return undefined;
  }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
    return undefined;
  }

  const wireModel = inference.model.wireModel;
  const catalog = findPiCatalogModel(wireModel);
  const modelMeta = {
    id: wireModel,
    name: wireModel,
    api: endpoint.protocol,
    provider: inference.model.providerId,
    baseUrl: base.origin,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: inference.model.contextWindow ?? catalog?.contextWindow ?? PI_UNKNOWN_MODEL_CONTEXT_WINDOW,
    maxTokens: inference.model.maxTokens ?? catalog?.maxTokens ?? PI_UNKNOWN_MODEL_MAX_TOKENS,
  } as PiRecoveryModel;

  const strategyName = options.metadata?.compaction_strategy === "opencode-style"
    ? "opencode-style"
    : "cc-style";
  const maxSummaryTokens = typeof options.metadata?.compaction_max_summary_tokens === "number"
    && Number.isFinite(options.metadata.compaction_max_summary_tokens)
    ? options.metadata.compaction_max_summary_tokens
    : undefined;
  const summaryPrompt = typeof options.metadata?.compaction_summary_prompt === "string"
    ? options.metadata.compaction_summary_prompt
    : resolveCompactionSummaryInstructions(options.agent);
  const policy = new PiSummaryCompactionPolicy(strategyName, {
    minMessages: 1,
    ...(maxSummaryTokens === undefined ? {} : { maxSummaryTokens }),
    ...(summaryPrompt === undefined ? {} : { summaryPrompt }),
  });

  const fetcher = options.fetch ?? globalThis.fetch;
  const models: PiRecoveryModels = {
    completeSimple: (async (_model, context, requestOptions) => {
      const signal = requestOptions?.signal;
      signal?.throwIfAborted();
      const system = context.systemPrompt ?? "";
      const userPrompt = context.messages
        .map((message) => (typeof message.content === "string"
          ? message.content
          : message.content
              .filter((block): block is { type: "text"; text: string } => block.type === "text")
              .map((block) => block.text)
              .join("\n")))
        .filter((part) => part.length > 0)
        .join("\n\n");
      const maxOutputTokens = requestOptions?.maxTokens ?? 2_000;
      let path: string;
      let body: object;
      switch (endpoint.protocol) {
        case "anthropic-messages":
          path = "/v1/messages";
          body = {
            model: wireModel,
            max_tokens: maxOutputTokens,
            system,
            messages: [{ role: "user", content: userPrompt }],
            stream: false,
          };
          break;
        case "openai-responses":
          path = "/responses";
          body = {
            model: wireModel,
            max_output_tokens: maxOutputTokens,
            instructions: system,
            input: userPrompt,
            stream: false,
          };
          break;
        case "gemini":
          path = `/v1beta/models/${encodeURIComponent(wireModel)}:generateContent`;
          body = {
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: "user", parts: [{ text: userPrompt }] }],
            generationConfig: { maxOutputTokens },
          };
          break;
      }

      let response: Response;
      try {
        response = await fetcher(
          new URL(`/v1/oma/inference-proxy/${encodeURIComponent(options.sessionId)}/${endpoint.proxyPathSegment}${path}`, base),
          {
            method: "POST",
            signal,
            redirect: "error",
            headers: {
              authorization: `Bearer ${inference.sessionsToken}`,
              "content-type": "application/json",
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify(body),
          },
        );
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw new Error(`Compaction gateway transport failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Compaction gateway HTTP ${response.status}`);
      }
      const payload = asRecord(await response.json());
      const usage = asRecord(payload.usage ?? payload.usageMetadata);
      const inputTokens = finiteOrZero(usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount);
      const outputTokens = finiteOrZero(usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount);
      const cacheRead = finiteOrZero(
        usage.cache_read_input_tokens
          ?? asRecord(usage.prompt_tokens_details).cached_tokens
          ?? usage.cachedContentTokenCount,
      );
      const cacheWrite = finiteOrZero(usage.cache_creation_input_tokens);
      const text = extractGatewayText(endpoint.protocol, payload);
      return {
        role: "assistant",
        content: text ? [{ type: "text", text }] : [],
        api: endpoint.protocol,
        provider: inference.model.providerId,
        model: wireModel,
        usage: {
          input: inputTokens,
          output: outputTokens,
          cacheRead,
          cacheWrite,
          totalTokens: inputTokens + outputTokens + cacheRead + cacheWrite,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      } as PiRecoveryAssistantMessage;
    }) as PiRecoveryCompleteSimple,
  } as PiRecoveryModels;

  return createPiRecoverySummarizer({
    models,
    model: modelMeta,
    policy,
    sessionId: options.sessionId,
  });
}

export function wireCompactionBoundaryEvent(
  boundary: AcpCompactionBoundaryPayload,
  id: string,
  processedAt: string,
): ManagedRuntimeEventWire {
  return {
    id,
    processed_at: processedAt,
    ...boundary,
  } as ManagedRuntimeEventWire;
}

export function buildWorkRecoveryWarning(
  reason: ManagedHarnessRecoveryReason,
  result: RecoverAcpContextResult,
  id: string,
  processedAt: string,
): ManagedRuntimeEventWire {
  const message = result.exceedsLimit
    ? result.compacted && !result.stillExceedsLimit
      ? "Agent-native session state was unavailable; recovered history exceeded the context budget and was compacted from canonical OpenMA history."
      : result.compacted
        ? "Agent-native session state was unavailable; recovered history was compacted but the prompt still exceeds the context budget. Full current request and platform instructions were retained without truncation."
        : "Agent-native session state was unavailable; recovered history exceeded the context budget and compaction did not succeed. Full usable history was retained without truncation."
    : "Agent-native session state was unavailable; continued from canonical OpenMA history.";
  return {
    id,
    type: "session.warning",
    processed_at: processedAt,
    source: "acp_semantic_recovery",
    message,
    details: {
      reason,
      compacted: result.compacted,
      persisted: result.persisted,
      exceeds_limit: result.exceedsLimit,
      still_exceeds_limit: result.stillExceedsLimit,
      estimated_tokens: result.estimatedTokens,
      budget_tokens: result.budgetTokens,
      ...(result.compactionError === undefined ? {} : { compaction_error: result.compactionError }),
      ...(result.coverage === undefined ? {} : { coverage: result.coverage }),
    },
  } as ManagedRuntimeEventWire;
}

export async function classifyCompactionPersistenceResponse(
  response: Response,
  expectedEventId: string,
): Promise<AcpCompactionPersistenceResult> {
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    return { status: "fenced", reason: "claim_lost" };
  }
  if (response.status === 409) {
    const payload = await response.json().catch(() => null);
    const reason = asRecord(payload).reason;
    if (reason === "compaction_interrupted") {
      return { status: "fenced", reason: "interrupted" };
    }
    if (reason === "compaction_concurrent_input") {
      return { status: "fenced", reason: "concurrent_input" };
    }
    if (reason === "compaction_stale_coverage") {
      return { status: "fenced", reason: "stale_coverage" };
    }
    return { status: "fenced", reason: "claim_lost" };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { status: "failed", message: `HTTP ${response.status}` };
  }
  const receipt = await response.json().catch(() => null);
  const data = asRecord(receipt).data;
  if (!Array.isArray(data) || data.length !== 1 || asRecord(data[0]).id !== expectedEventId) {
    return { status: "failed", message: "Invalid durable compaction receipt" };
  }
  return { status: "persisted" };
}

function extractGatewayText(
  protocol: "anthropic-messages" | "openai-responses" | "gemini",
  payload: Record<string, unknown>,
): string {
  if (protocol === "openai-responses") {
    const output = Array.isArray(payload.output) ? payload.output : [];
    return output
      .flatMap((item) => {
        const content = asRecord(item).content;
        return Array.isArray(content) ? content : [];
      })
      .filter((block) => asRecord(block).type === "output_text" && typeof asRecord(block).text === "string")
      .map((block) => asRecord(block).text as string)
      .join("");
  }
  if (protocol === "anthropic-messages") {
    const content = Array.isArray(payload.content) ? payload.content : [];
    return content
      .filter((block) => asRecord(block).type === "text" && typeof asRecord(block).text === "string")
      .map((block) => asRecord(block).text as string)
      .join("");
  }
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const parts = asRecord(asRecord(candidates[0]).content).parts;
  return (Array.isArray(parts) ? parts : [])
    .filter((part) => typeof asRecord(part).text === "string")
    .map((part) => asRecord(part).text as string)
    .join("");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function finiteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
