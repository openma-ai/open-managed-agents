import {
  generateText,
  jsonSchema,
  tool,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai";
import {
  createIndependentSandboxOutcomeEvaluator,
  type IndependentEvaluatorLimits,
  type OutcomeEvaluatorMessage,
  type OutcomeEvaluatorModelStepInput,
  type OutcomeEvaluatorModelStepResult,
  type OutcomeEvaluatorToolCall,
  type OutcomeEvaluatorToolDefinition,
  type SessionOutcomeRubricSourcePort,
  type SessionOutcomeUsage,
} from "@open-managed-agents/session-outcomes";
import type {
  EvaluateManagedNodeOutcome,
  ManagedNodeOutcomeEvaluationPort,
  ManagedNodeOutcomeEvaluationResult,
} from "./node-managed-session-runner.js";

export interface NodeManagedJudgeUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface NodeManagedJudgeInput<Model> {
  model: Model;
  system: string;
  prompt: string;
  abortSignal: AbortSignal;
}

export interface NodeManagedModelStepInput<Model> extends OutcomeEvaluatorModelStepInput {
  model: Model;
}

export interface NodeManagedOutcomeEvaluatorDependencies<Model> {
  buildModel(input: {
    workspaceId: string;
    session: EvaluateManagedNodeOutcome["session"];
    environment: EvaluateManagedNodeOutcome["environment"];
  }): Promise<Model>;
  /** Multi-turn tool-calling model step for the independent sandbox evaluator. */
  modelStep?(
    input: NodeManagedModelStepInput<Model>,
  ): Promise<OutcomeEvaluatorModelStepResult>;
  /** Legacy text-only judge fallback for callers/tests that only inject `judge`. */
  judge?(input: NodeManagedJudgeInput<Model>): Promise<{
    text: string;
    usage: NodeManagedJudgeUsage;
  }>;
  /** Workspace Files for `{ type: "file" }` rubrics. Absent: such rubrics fail. */
  rubricFiles?(workspaceId: string): SessionOutcomeRubricSourcePort;
  /** Optional evaluator step/tool/timeout limits. */
  limits?: IndependentEvaluatorLimits;
}

const noRubricFiles: SessionOutcomeRubricSourcePort = {
  read: async () => ({ type: "unavailable", reason: "file rubrics are not configured" }),
};

function toAiSdkMessages(messages: readonly OutcomeEvaluatorMessage[]): ModelMessage[] {
  return messages.map((message): ModelMessage => {
    if (message.role === "user") {
      return { role: "user", content: message.content };
    }
    if (message.role === "assistant") {
      const content: Array<
        | { type: "text"; text: string }
        | { type: "tool-call"; toolCallId: string; toolName: string; input: Record<string, unknown> }
      > = [];
      if (message.text) {
        content.push({ type: "text", text: message.text });
      }
      for (const call of message.toolCalls ?? []) {
        content.push({
          type: "tool-call",
          toolCallId: call.id,
          toolName: call.name,
          input: call.input,
        });
      }
      return content.length === 0
        ? { role: "assistant", content: "" }
        : { role: "assistant", content };
    }
    return {
      role: "tool",
      content: message.results.map((item) => ({
        type: "tool-result" as const,
        toolCallId: item.toolCallId,
        toolName: item.toolName,
        output: {
          type: item.isError ? ("error-text" as const) : ("text" as const),
          value: item.output,
        },
      })),
    };
  });
}

function toAiSdkTools(definitions: readonly OutcomeEvaluatorToolDefinition[]): ToolSet {
  const entries = definitions.map((def) => [
    def.name,
    tool({
      description: def.description,
      inputSchema: jsonSchema(def.inputSchema as never),
    }),
  ]);
  return Object.fromEntries(entries);
}

/**
 * Default AI SDK single-step model invocation for Node's independent outcome
 * evaluator. Executes one model turn with the scoped evaluator tool schemas
 * (without AI SDK tool `execute` hooks) so `@open-managed-agents/session-outcomes`
 * owns the entire multi-turn verification loop, tool bounds, and usage totals.
 */
export async function runNodeOutcomeModelStep(
  input: NodeManagedModelStepInput<LanguageModel>,
): Promise<OutcomeEvaluatorModelStepResult> {
  const result = await generateText({
    model: input.model,
    system: input.system,
    messages: toAiSdkMessages(input.messages),
    tools: toAiSdkTools(input.tools),
    maxOutputTokens: 1600,
    abortSignal: input.abortSignal,
  });
  const toolCalls: OutcomeEvaluatorToolCall[] = (result.toolCalls ?? []).map((call) => ({
    id: call.toolCallId,
    name: call.toolName,
    input:
      call.input !== null && typeof call.input === "object" && !Array.isArray(call.input)
        ? (call.input as Record<string, unknown>)
        : {},
  }));
  const rawUsage = result.usage as
    | {
        inputTokens?: number;
        outputTokens?: number;
        inputTokenDetails?: {
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
        };
        cacheReadInputTokens?: number;
        cacheCreationInputTokens?: number;
        cachedInputTokens?: number;
      }
    | undefined;
  const cacheRead = rawUsage?.inputTokenDetails?.cacheReadTokens ?? rawUsage?.cacheReadInputTokens;
  const cacheCreation =
    rawUsage?.inputTokenDetails?.cacheWriteTokens ??
    rawUsage?.cacheCreationInputTokens ??
    rawUsage?.cachedInputTokens;
  const usage: SessionOutcomeUsage | undefined = rawUsage
    ? {
        input_tokens: rawUsage.inputTokens ?? 0,
        output_tokens: rawUsage.outputTokens ?? 0,
        ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
        ...(cacheCreation !== undefined ? { cache_creation_input_tokens: cacheCreation } : {}),
      }
    : undefined;
  return {
    text: result.text || "",
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

/**
 * Node adapter for the per-iteration outcome evaluation Port. Delegates to
 * `@open-managed-agents/session-outcomes`'s shared independent sandbox
 * evaluator (the same core Cloudflare uses), running directly against the
 * parent Session's original sandbox with multi-turn tool calls, bounded limits,
 * parent execution-fence authority checks, and exact usage aggregation.
 */
export class NodeManagedOutcomeEvaluator<Model>
  implements ManagedNodeOutcomeEvaluationPort
{
  constructor(
    private readonly dependencies: NodeManagedOutcomeEvaluatorDependencies<Model>,
  ) {
    if (!dependencies.modelStep && !dependencies.judge) {
      throw new Error("NodeManagedOutcomeEvaluator requires either modelStep or judge");
    }
  }

  async evaluate(
    input: EvaluateManagedNodeOutcome,
  ): Promise<ManagedNodeOutcomeEvaluationResult> {
    const model = await this.dependencies.buildModel({
      workspaceId: input.workspaceId,
      session: input.session,
      environment: input.environment,
    });
    const evaluator = createIndependentSandboxOutcomeEvaluator<
      EvaluateManagedNodeOutcome["historyEvents"]
    >({
      ...(this.dependencies.modelStep !== undefined
        ? {
            modelStep: () => (stepInput) =>
              this.dependencies.modelStep!({
                model,
                ...stepInput,
              }),
          }
        : {}),
      ...(this.dependencies.judge !== undefined
        ? {
            judge: () => async (prompt, signal) => {
              const judged = await this.dependencies.judge!({
                model,
                system: prompt.system,
                prompt: prompt.user,
                abortSignal: signal ?? input.abortSignal,
              });
              return {
                text: judged.text,
                usage: {
                  input_tokens: judged.usage.inputTokens,
                  output_tokens: judged.usage.outputTokens,
                },
              };
            },
          }
        : {}),
      files: this.dependencies.rubricFiles?.(input.workspaceId) ?? noRubricFiles,
      sandbox: () => input.sandbox ?? null,
      history: (events) => applicationTranscriptEvents(events ?? []),
      ...(input.isParentAuthorityCurrent !== undefined
        ? { isParentAuthorityCurrent: input.isParentAuthorityCurrent }
        : {}),
      ...(input.onStepUsage !== undefined
        ? { onStepUsage: (usage) => input.onStepUsage!(toUsage(usage)) }
        : {}),
      ...(this.dependencies.limits !== undefined ? { limits: this.dependencies.limits } : {}),
    });
    const prepared = await evaluator.prepare({
      outcome: {
        outcomeId: input.outcome.outcomeId,
        description: input.outcome.description,
        rubric: input.outcome.rubric,
        maxIterations: input.outcome.maxIterations,
      },
      abortSignal: input.abortSignal,
    });
    if (prepared.type === "failed") {
      return { result: "failed", explanation: prepared.explanation, usage: toUsage(undefined) };
    }
    const evaluation = await prepared.evaluator.evaluate({
      iteration: input.iteration,
      abortSignal: input.abortSignal,
      snapshot: input.historyEvents,
    });
    return {
      result: evaluation.result,
      explanation: evaluation.explanation,
      usage: toUsage(evaluation.usage),
      ...(evaluation.evidence !== undefined ? { evidence: evaluation.evidence } : {}),
      ...(evaluation.completeness !== undefined ? { completeness: evaluation.completeness } : {}),
    };
  }
}

function toUsage(usage: SessionOutcomeUsage | undefined): ManagedNodeOutcomeEvaluationResult["usage"] {
  return {
    cacheCreationInputTokens: usage?.cache_creation_input_tokens ?? 0,
    cacheReadInputTokens: usage?.cache_read_input_tokens ?? 0,
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
  };
}

/** The judge reads agent.message text; application events carry it as content. */
function applicationTranscriptEvents(events: EvaluateManagedNodeOutcome["historyEvents"]): unknown[] {
  return events.map((event) => ({ ...event, processed_at: event.processedAt }));
}
