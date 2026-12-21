import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { SessionEvent, ToolsetConfig } from "@open-managed-agents/shared";
import { isMcpToolName } from "@open-managed-agents/session-runtime-contract/tool-result";
import type { HarnessContext } from "./interface";
import { ALL_TOOLS } from "./tools";
import { MCP_INVOKE_TOOL_NAME, resolveProxiedToolCall } from "./tool-proxy";
import {
  resolveSkillAssemblyConfig,
  resolveSkillPermission,
} from "./assembly/skill-config";
import type { SkillMountDescriptor } from "./skills";

const BUILTIN_TOOLS = new Set(ALL_TOOLS);
const ASSEMBLY_BUILTIN_TOOLS = new Set(["tool_search", "skill", "history", "notes"]);

/** MCP calls use their own event family; the proxy and assembly tools are built-in. */
export const isMcpTool = (name: string): boolean => isMcpToolName(name);

export const isBuiltinTool = (name: string): boolean =>
  BUILTIN_TOOLS.has(name)
  || ASSEMBLY_BUILTIN_TOOLS.has(name)
  || isMcpTool(name)
  || name === MCP_INVOKE_TOOL_NAME
  || name.startsWith("call_agent_");

function assemblyToolRequiresConfirmation(
  toolName: string,
  input: Record<string, unknown>,
  options?: { agent?: AgentConfig; skillMounts?: readonly SkillMountDescriptor[] },
): boolean {
  if (!options?.agent) return false;
  if (toolName === "skill") {
    const skillId = typeof input.skill_id === "string" ? input.skill_id : "";
    if (!skillId) return false;
    const mount = options.skillMounts?.find((m) => m.skillId === skillId)
      ?? { skillId, name: skillId };
    const skillConfig = resolveSkillAssemblyConfig(options.agent);
    return resolveSkillPermission(mount, skillConfig) === "ask";
  }
  const toolset = (options.agent.tools ?? []).find(
    (entry) => entry.type === "agent_toolset_20260401",
  ) as ToolsetConfig | undefined;
  const specific = toolset?.configs?.find((candidate) => candidate.name === toolName);
  return specific?.permission_policy?.type === "always_ask";
}

/** Bind permission telemetry and history before the first tool can execute.
 *
 * The Pi loop builds tools before it starts the Agent. If the sink is only
 * bound while projecting the later `agent.tool_use` event, the cached judge
 * result has already been produced and its `aux.model_call` telemetry is
 * lost. Binding at the loop boundary keeps the execution and event paths on
 * the same live runtime.
 */
export function bindHarnessToolPermissionRuntime(
  runtime: HarnessContext["runtime"],
  tools: Record<string, any>,
): void {
  for (const target of Object.values(tools)) {
    const permission = target?.metadata?.openmaPermission as {
      bindEventSink?: (broadcast: (event: SessionEvent) => void) => void;
      bindHistory?: (getHistory: () => SessionEvent[]) => void;
    } | undefined;
    permission?.bindEventSink?.(runtime.broadcast.bind(runtime));
    permission?.bindHistory?.(() => runtime.history.getEvents());
  }
}

function extractMcpServerName(toolName: string): string {
  if (toolName.startsWith("mcp__")) {
    const withoutPrefix = toolName.slice("mcp__".length);
    const separator = withoutPrefix.indexOf("__");
    return separator >= 0 ? withoutPrefix.slice(0, separator) : withoutPrefix;
  }
  const withoutPrefix = toolName.slice(4);
  if (withoutPrefix.endsWith("_list_tools")) {
    return withoutPrefix.slice(0, withoutPrefix.length - "_list_tools".length);
  }
  const lastUnderscore = withoutPrefix.lastIndexOf("_");
  return lastUnderscore > 0 ? withoutPrefix.slice(0, lastUnderscore) : withoutPrefix;
}

/** Shared wire projection for Pi and ACP tool-call events. */
export async function emitHarnessToolUseFromCall(
  runtime: HarnessContext["runtime"],
  tools: Record<string, any>,
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
  options?: { agent?: AgentConfig; skillMounts?: readonly SkillMountDescriptor[] },
): Promise<void> {
  const resolved = resolveProxiedToolCall(toolName, input);
  const target = tools[resolved.toolName] as {
    execute?: unknown;
    metadata?: { openmaPermission?: {
      policy?: string;
      bindEventSink?: (broadcast: (event: SessionEvent) => void) => void;
      bindHistory?: (getHistory: () => SessionEvent[]) => void;
      evaluate?: (id: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ decision: "allow" | "deny" | "ask"; reason?: string }>;
    } };
  } | undefined;
  const permission = target?.metadata?.openmaPermission;
  permission?.bindEventSink?.(runtime.broadcast);
  permission?.bindHistory?.(() => runtime.history.getEvents());
  const evaluated = permission?.policy === "auto" && permission.evaluate
    ? await permission.evaluate(
      toolCallId,
      resolved.args && typeof resolved.args === "object" && !Array.isArray(resolved.args)
        ? resolved.args as Record<string, unknown>
        : {},
      runtime.abortSignal,
    )
    : undefined;
  if (isMcpTool(toolName)) {
    const registeredServerName = tools[toolName]?.metadata?.serverName;
    runtime.broadcast({
      type: "agent.mcp_tool_use",
      id: toolCallId,
      mcp_server_name:
        typeof registeredServerName === "string" && registeredServerName.length > 0
          ? registeredServerName
          : extractMcpServerName(toolName),
      name: toolName,
      input,
      ...(evaluated ? { evaluated_permission: evaluated.decision } : {}),
    });
    return;
  }
  const isAssemblyBuiltin = ASSEMBLY_BUILTIN_TOOLS.has(toolName);
  const assemblyAsk = isAssemblyBuiltin && assemblyToolRequiresConfirmation(toolName, input, options);
  const event: SessionEvent = isBuiltinTool(toolName) || tools[toolName]?.metadata?.openmaBuiltin === true
    ? {
        type: "agent.tool_use",
        id: toolCallId,
        name: toolName,
        input,
        ...(evaluated
          ? { evaluated_permission: evaluated.decision }
          : assemblyAsk
            ? { evaluated_permission: "ask" as const }
            : (isAssemblyBuiltin || tools[resolved.toolName]?.execute ? {} : { evaluated_permission: "ask" as const })),
      }
    : {
        type: "agent.custom_tool_use",
        id: toolCallId,
        name: toolName,
        input,
      } as SessionEvent;
  runtime.broadcast(event);
}

