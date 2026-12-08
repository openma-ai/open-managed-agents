/**
 * Node confirmed-tool executor adapter.
 * Tool-result contract & error/exception classification: `docs/tool-result-contract.md` (#412 / #413).
 */
import {
  classifyToolExecutionError,
  toToolResultDomainContentBlocks,
} from "@open-managed-agents/session-runtime-contract/tool-result";
import type { JsonObject } from "@open-managed-agents/managed-agents-application";
import type {
  ManagedNodeConfirmedToolExecutionPort,
  ManagedNodeConfirmedToolExecutionResult,
  ExecuteManagedNodeConfirmedTool,
} from "./node-managed-session-runner.js";

interface ExecutableToolOptions {
  abortSignal: AbortSignal;
  messages: [];
  toolCallId: string;
}

interface ExecutableTool {
  execute?: (
    input: JsonObject,
    options: ExecutableToolOptions,
  ) => unknown | Promise<unknown>;
}

export interface NodeManagedConfirmedToolExecutorDependencies {
  buildExecutableTools(
    input: Omit<ExecuteManagedNodeConfirmedTool, "confirmation" | "toolUse" | "abortSignal">,
  ): Promise<Record<string, ExecutableTool>>;
}

export class NodeManagedConfirmedToolExecutor
  implements ManagedNodeConfirmedToolExecutionPort
{
  constructor(
    private readonly dependencies: NodeManagedConfirmedToolExecutorDependencies,
  ) {}

  async execute(
    input: ExecuteManagedNodeConfirmedTool,
  ): Promise<ManagedNodeConfirmedToolExecutionResult> {
    input.abortSignal.throwIfAborted();
    const tools = await this.dependencies.buildExecutableTools({
      workspaceId: input.workspaceId,
      session: input.session,
      environment: input.environment,
      sandbox: input.sandbox,
    });
    const tool = tools[input.toolUse.name];
    if (tool?.execute === undefined) {
      return {
        content: [{ type: "text", text: `Confirmed tool ${input.toolUse.name} is not executable` }],
        isError: true,
      };
    }
    input.abortSignal.throwIfAborted();
    try {
      const value = await tool.execute(input.toolUse.input, {
        abortSignal: input.abortSignal,
        messages: [],
        toolCallId: input.toolUse.id,
      });
      return {
        content: toToolResultDomainContentBlocks(value),
        isError: false,
      };
    } catch (error) {
      const classified = classifyToolExecutionError(error, { signal: input.abortSignal });
      if (classified.kind === "rethrow") throw classified.error;
      if (classified.kind === "dispatched_unknown") {
        return {
          content: classified.domainContent,
          isError: true,
          outcome: "dispatched_unknown",
        };
      }
      return {
        content: classified.domainContent,
        isError: true,
      };
    }
  }
}
