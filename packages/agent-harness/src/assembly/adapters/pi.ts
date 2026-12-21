import { Type } from "@earendil-works/pi-ai";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolsetConfig } from "@open-managed-agents/shared";
import {
  DEFAULT_MAX_TOOL_CONCURRENCY,
  ToolConcurrencyScheduler,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import type { HarnessContext } from "../../interface";
import { toolsToPi } from "../../pi-loop-tools";
import { resolveCompactionTriggerInputTokens } from "../../compaction-config";
import { createToolCatalogSearch } from "../components/tool-catalog-search";
import { createMcpInvokeTool } from "../components/mcp-invoke";
import { supportsNativeToolLoading } from "../model-capabilities";
import { MCP_INVOKE_TOOL_NAME } from "../../tool-proxy";
import { createToolExposureStrategy } from "../strategies/exposure";
import { planSkillExposure } from "../strategies/skill-exposure";
import {
  measureContextWindowUsage,
  resolveContextWindowPolicy,
  type ContextWindowPolicyStrategy,
} from "../strategies/context-window";
import { buildToolCatalog, isMcpToolName } from "../catalog";
import { resolveToolAssemblyConfig } from "../config";
import {
  isSkillAutoInlinable,
  isSkillModelAccessible,
  resolveSkillAssemblyConfig,
  resolveSkillPermission,
  resolveSkillVisibility,
  type SkillAssemblyConfig,
} from "../skill-config";
import { resolveReassemblyConfig } from "../reassembly-config";
import { resolvePostCompactionAssembly } from "../post-compaction-reassembly";
import {
  broadcastLoadedToolNames,
  restoreLoadedToolNames,
} from "../loaded-tools-state";
import {
  broadcastLoadedSkillIds,
  restoreLoadedSkillIds,
  restoreLoadedSkillIdsSinceLastBoundary,
} from "../loaded-skills-state";
import { createDeferredHintCoordinator } from "../strategies/deferred-hints";
import type { DeferredHintBootstrapMessage } from "../strategies/deferred-hints";
import { skillMountsFromContext } from "../skills/resolve-context";
import { parseSkillCatalogName, skillCatalogName } from "../skills/types";
import type { AssemblyState, ToolCatalogEntry } from "../types";
import type { SkillMountDescriptor } from "../../skills";

const TOOL_SEARCH_NAME = "tool_search";
const SKILL_TOOL_NAME = "skill";

export interface PiToolAssemblyOptions {
  /** Optional explicit pluggable context-window policy override. */
  contextWindowPolicy?: ContextWindowPolicyStrategy;
}

export interface PiToolAssembly {
  initialTools: AgentTool[];
  systemPrompt: string;
  /** User messages to prepend before the first model turn (strategy-specific). */
  bootstrapTurnMessages: DeferredHintBootstrapMessage[];
  attach(agent: Agent): void;
  getState(): AssemblyState;
}

function formatSearchResult(
  entries: ToolCatalogEntry[],
  tools: AgentTool[],
  mounts: SkillMountDescriptor[],
  skillConfig: SkillAssemblyConfig,
): string {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const mountsById = new Map(mounts.map((mount) => [mount.skillId, mount]));
  const lines: string[] = [];
  for (const entry of entries) {
    const skillId = parseSkillCatalogName(entry.name);
    if (skillId) {
      const mount = mountsById.get(skillId);
      const visibility = mount ? resolveSkillVisibility(mount, skillConfig) : "on";
      const permission = mount ? resolveSkillPermission(mount, skillConfig) : "allow";
      lines.push(`## ${entry.name}`);
      if (visibility !== "name-only") {
        lines.push(entry.description);
      }
      if (permission === "ask") {
        lines.push("");
        lines.push("Permission: requires explicit user confirmation before loading.");
      } else if (mount && isSkillAutoInlinable(mount, skillConfig) && mount.body?.trim()) {
        lines.push("");
        lines.push(mount.body);
      } else if (mount) {
        lines.push("");
        lines.push(`Read: \`${mount.mountRoot}SKILL.md\``);
      }
      lines.push("");
      continue;
    }
    const tool = byName.get(entry.name);
    lines.push(`## ${entry.name}`);
    lines.push(entry.description);
    if (tool) {
      lines.push("");
      lines.push("```json");
      lines.push(JSON.stringify(tool.parameters, null, 2));
      lines.push("```");
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

function skillCatalogEntries(
  mounts: SkillMountDescriptor[],
  deferredSkillIds: string[],
  skillConfig: SkillAssemblyConfig,
): ToolCatalogEntry[] {
  const byId = new Map(mounts.map((mount) => [mount.skillId, mount]));
  const entries: ToolCatalogEntry[] = [];
  for (const skillId of deferredSkillIds) {
    const mount = byId.get(skillId);
    if (!mount || !isSkillModelAccessible(mount, skillConfig)) continue;
    const visibility = resolveSkillVisibility(mount, skillConfig);
    entries.push({
      name: skillCatalogName(skillId),
      description: visibility === "name-only"
        ? mount.name
        : (mount.description || mount.name || skillId),
      serverName: "skill",
    });
  }
  return entries;
}

function appendPromptSection(systemPrompt: string, section: string): string {
  if (!section.trim()) return systemPrompt;
  return `${systemPrompt}\n\n${section.trim()}`;
}

/**
 * In pi-agent-core 1.1.0, `Agent` stores the system prompt in the leading
 * `role: "system"` message of `context.messages` and streams `context.messages`
 * directly without re-reading `context.systemPrompt`. Keeping both fields in
 * sync ensures dynamic per-request prompt updates (such as usage hints) reach
 * every provider while staying cache-identical when the prompt does not change.
 */
function syncSystemPromptMessage<T extends { role: string }>(
  messages: T[],
  nextSystemPrompt: string,
): T[] {
  if (messages.length === 0 || messages[0]?.role !== "system") return messages;
  const first = messages[0] as T & { content?: unknown };
  if (first.content === nextSystemPrompt) return messages;
  return [{ ...first, content: nextSystemPrompt }, ...messages.slice(1)];
}

/**
 * Resolve explicit per-tool enablement and permission policy from `agent_toolset_20260401.configs`
 * for assembly-owned policy tools (`history`, `notes`).
 * Policy tools default to enabled + always_allow when the context-window policy activates them,
 * unless explicitly disabled or gated with `always_ask` in the agent's toolset config.
 */
function explicitAssemblyToolConfig(
  ctx: HarnessContext,
  toolName: string,
): { enabled: boolean; alwaysAsk: boolean } {
  const tools = ctx.agent.tools ?? [];
  const toolset = tools.find((entry) => entry.type === "agent_toolset_20260401") as ToolsetConfig | undefined;
  const specific = toolset?.configs?.find((candidate) => candidate.name === toolName);
  if (!specific) return { enabled: true, alwaysAsk: false };
  return {
    enabled: specific.enabled !== false,
    alwaysAsk: specific.permission_policy?.type === "always_ask",
  };
}

function applyAssemblyToolPermissions(
  ctx: HarnessContext,
  policyTools: AgentTool[],
): AgentTool[] {
  const result: AgentTool[] = [];
  for (const tool of policyTools) {
    const cfg = explicitAssemblyToolConfig(ctx, tool.name);
    if (!cfg.enabled) continue;
    if (!cfg.alwaysAsk) {
      result.push(tool);
      continue;
    }
    result.push({
      ...tool,
      execute: async (toolCallId) => {
        ctx.runtime.pendingConfirmations ??= [];
        if (!ctx.runtime.pendingConfirmations.includes(toolCallId)) {
          ctx.runtime.pendingConfirmations.push(toolCallId);
        }
        return {
          content: [{ type: "text", text: `Tool confirmation required for ${tool.name}` }],
          details: { openmaPendingConfirmation: true, openmaPermissionDecision: "ask" },
          terminate: true,
        };
      },
    });
  }
  return result;
}

export function createPiToolAssembly(
  ctx: HarnessContext,
  options: PiToolAssemblyOptions = {},
): PiToolAssembly {
  const toolConfig = resolveToolAssemblyConfig(ctx.agent);
  const skillConfig = resolveSkillAssemblyConfig(ctx.agent);
  const reassemblyConfig = resolveReassemblyConfig(ctx.agent);
  const contextWindowPolicy = options.contextWindowPolicy
    ?? resolveContextWindowPolicy(reassemblyConfig);
  const model = ctx.pi!.model;
  // Without native mid-conversation tool declarations, loading a deferred tool would resend the
  // whole tool list and invalidate the cached prefix. Such models reach deferred tools through
  // `mcp_invoke` instead, so their tool list stays fixed for the session.
  const nativeToolLoading = supportsNativeToolLoading(model);
  const deferredHints = createDeferredHintCoordinator(
    toolConfig.deferredHintStrategy ?? (nativeToolLoading ? "claude_code" : "pi"),
  );
  const exposure = createToolExposureStrategy();
  const search = createToolCatalogSearch();
  const skillMounts = skillMountsFromContext(ctx);
  const accessibleSkillMounts = skillMounts.filter((mount) => isSkillModelAccessible(mount, skillConfig));
  const mountsById = new Map(skillMounts.map((mount) => [mount.skillId, mount]));
  const scheduler = new ToolConcurrencyScheduler({ maxConcurrency: DEFAULT_MAX_TOOL_CONCURRENCY });
  const hostTools = toolsToPi(ctx, { scheduler });
  const policyTools = applyAssemblyToolPermissions(
    ctx,
    contextWindowPolicy.createTools?.({
      ctx,
      scheduler,
      getEvents: () => ctx.runtime.history.getEvents(),
      broadcast: ctx.runtime.broadcast.bind(ctx.runtime),
      config: reassemblyConfig,
    }) ?? [],
  );
  const policyToolNames = new Set(policyTools.map((tool) => tool.name));
  const allTools = [
    ...hostTools.filter((tool) => !policyToolNames.has(tool.name)),
    ...policyTools,
  ];
  const deferrablePolicyNames = new Set(
    (contextWindowPolicy.deferrableToolNames?.(reassemblyConfig) ?? []).filter((name) =>
      policyToolNames.has(name),
    ),
  );
  const toolCatalog = buildToolCatalog(allTools);
  const events = ctx.runtime.history.getEvents();
  const loadedTools = restoreLoadedToolNames(events);
  const loadedSkills = restoreLoadedSkillIds(events);
  const currentWindowLoadedSkills = restoreLoadedSkillIdsSinceLastBoundary(events);
  const allowedToolNames = new Set(allTools.map((tool) => tool.name));
  const baseSystemPrompt = ctx.systemPrompt;

  const postCompaction = resolvePostCompactionAssembly({
    events,
    mounts: skillMounts,
    loadedTools,
    allowedToolNames,
    skillConfig,
    config: reassemblyConfig,
    model,
    broadcast: ctx.runtime.broadcast.bind(ctx.runtime),
  });
  const postCompactionSkillSection = postCompaction.skillRetentionSection;

  function combinedSearchCatalog(): ToolCatalogEntry[] {
    const liveSkillPlan = planSkillExposure({
      mounts: skillMounts,
      loadedSkillIds: currentWindowLoadedSkills,
      config: skillConfig,
      model,
    });
    return [
      ...toolCatalog,
      ...skillCatalogEntries(skillMounts, liveSkillPlan.deferredSkillIds, skillConfig),
    ];
  }

  const skillPlan = planSkillExposure({
    mounts: skillMounts,
    loadedSkillIds: currentWindowLoadedSkills,
    config: skillConfig,
    model,
  });

  const skillTool: AgentTool | undefined = skillConfig.mode === "tool" && accessibleSkillMounts.length > 0
    ? {
      name: SKILL_TOOL_NAME,
      label: SKILL_TOOL_NAME,
      executionMode: "parallel",
      description:
        "Load a skill's SKILL.md for the next turn. "
        + accessibleSkillMounts.map((m) => `${m.name} (${m.skillId})`).join("; "),
      parameters: Type.Object({
        skill_id: Type.String({ description: "Skill id from the available-skills list" }),
      }),
      execute: (toolCallId, params) => scheduler.run(
        { concurrency: "exclusive" },
        async () => {
          const record = params as { skill_id?: string };
          const skillId = typeof record.skill_id === "string" ? record.skill_id : "";
          const mount = mountsById.get(skillId);
          if (!mount || !isSkillModelAccessible(mount, skillConfig)) {
            return {
              content: [{ type: "text", text: `Skill not available or denied: ${skillId}` }],
              details: { denied: true, skillId },
              isError: true,
            };
          }
          if (resolveSkillPermission(mount, skillConfig) === "ask") {
            const approved = ctx.runtime.history.getEvents().some(
              (event) =>
                event.type === "user.tool_confirmation"
                && event.tool_use_id === toolCallId
                && event.result === "allow",
            );
            if (!approved) {
              ctx.runtime.pendingConfirmations ??= [];
              if (!ctx.runtime.pendingConfirmations.includes(toolCallId)) {
                ctx.runtime.pendingConfirmations.push(toolCallId);
              }
              return {
                content: [{ type: "text", text: `User confirmation required before loading skill "${mount.name}" (${skillId}).` }],
                details: {
                  openmaPendingConfirmation: true,
                  openmaPermissionDecision: "ask",
                  skillId,
                },
                terminate: true,
              };
            }
          }
          loadedSkills.add(skillId);
          currentWindowLoadedSkills.add(skillId);
          broadcastLoadedSkillIds(ctx.runtime.broadcast.bind(ctx.runtime), [skillId]);
          const body = mount.body?.trim()
            ? mount.body
            : `Read SKILL.md at ${mount.mountRoot}SKILL.md`;
          return {
            content: [{ type: "text", text: body }],
            details: { loadedSkillIds: [skillId] },
          };
        },
      ),
    }
    : undefined;

  const toolSearchPiTool: AgentTool = {
    name: TOOL_SEARCH_NAME,
    label: TOOL_SEARCH_NAME,
    executionMode: "parallel",
    description:
      "Search deferred MCP tools and deferred skills by keyword, server name, +required terms, or select:name1,name2. "
      + (nativeToolLoading
        ? "Loaded entries become available on the next model turn."
        : `Returns each tool's JSON schema; call the tools through ${MCP_INVOKE_TOOL_NAME}. `
          + "Loaded skills become available on the next model turn."),
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
      limit: Type.Optional(Type.Number({ description: "Max results (default from agent config)" })),
    }),
    execute: (_toolCallId, params) => scheduler.run(
      { concurrency: "exclusive" },
      async () => {
        const record = params as { query?: string; limit?: number };
        const query = typeof record.query === "string" ? record.query : "";
        const limit = typeof record.limit === "number"
          ? Math.max(1, Math.min(32, Math.floor(record.limit)))
          : toolConfig.searchLimit;
        const result = search.search(combinedSearchCatalog(), { query, limit });
        const loadedToolNames: string[] = [];
        const loadedSkillIds: string[] = [];
        for (const entry of result.entries) {
          const skillId = parseSkillCatalogName(entry.name);
          if (skillId) {
            const mount = mountsById.get(skillId);
            if (mount && isSkillModelAccessible(mount, skillConfig) && resolveSkillPermission(mount, skillConfig) === "allow") {
              loadedSkills.add(skillId);
              currentWindowLoadedSkills.add(skillId);
              loadedSkillIds.push(skillId);
            }
          } else if (nativeToolLoading && allowedToolNames.has(entry.name)) {
            loadedTools.add(entry.name);
            loadedToolNames.push(entry.name);
          }
        }
        if (loadedToolNames.length > 0) {
          broadcastLoadedToolNames(ctx.runtime.broadcast.bind(ctx.runtime), loadedToolNames);
        }
        if (loadedSkillIds.length > 0) {
          broadcastLoadedSkillIds(ctx.runtime.broadcast.bind(ctx.runtime), loadedSkillIds);
        }
        const header = nativeToolLoading
          ? `Loaded ${result.entries.length} item(s) for the next turn:`
          : `Found ${result.entries.length} item(s). Call tools through ${MCP_INVOKE_TOOL_NAME} `
            + `with {"tool_name": "<name>", "arguments": {...}}; skills are loaded for the next turn:`;
        const text = result.entries.length === 0
          ? "No tools matched. Try different keywords or select:tool_name."
          : `${header}\n\n${formatSearchResult(result.entries, allTools, skillMounts, skillConfig)}`;
        return {
          content: [{ type: "text", text }],
          details: { loadedToolNames, loadedSkillIds },
        };
      },
    ),
  };

  const allToolsByName = new Map(allTools.map((tool) => [tool.name, tool]));
  const mcpInvokeTool = nativeToolLoading
    ? undefined
    : createMcpInvokeTool({
      resolveTarget: (name) => (isMcpToolName(name) ? allToolsByName.get(name) : undefined),
      parallelDispatch: true,
    });

  const toolsWithSearch = [
    ...allTools.filter((t) =>
      t.name !== TOOL_SEARCH_NAME && t.name !== SKILL_TOOL_NAME && t.name !== MCP_INVOKE_TOOL_NAME),
    ...(skillTool ? [skillTool] : []),
    toolSearchPiTool,
    ...(mcpInvokeTool ? [mcpInvokeTool] : []),
  ];

  function deferredSkillIdsForSearch(): string[] {
    return planSkillExposure({
      mounts: skillMounts,
      loadedSkillIds: currentWindowLoadedSkills,
      config: skillConfig,
      model,
    }).deferredSkillIds;
  }

  function planTools() {
    const forceToolSearch = deferredSkillIdsForSearch().length > 0 || deferrablePolicyNames.size > 0;
    return exposure.plan({
      allTools: toolsWithSearch,
      loadedToolNames: loadedTools,
      config: toolConfig,
      model,
      forceToolSearch,
      nativeToolLoading,
      ...(deferrablePolicyNames.size > 0 ? { deferrableToolNames: deferrablePolicyNames } : {}),
    });
  }

  function currentPolicySection(): string {
    return contextWindowPolicy.buildSystemPromptSection?.({
      events: ctx.runtime.history.getEvents(),
      model,
      config: reassemblyConfig,
    }) ?? "";
  }

  function assembleSystemPrompt(
    plan: { toolSearchEnabled: boolean; deferredNames: string[] },
    skillSection: string,
    usageHint?: string,
  ): string {
    const sections = [
      skillSection,
      postCompactionSkillSection,
      currentPolicySection(),
      usageHint ?? "",
    ].filter((s) => s.trim().length > 0);
    const withSections = appendPromptSection(baseSystemPrompt, sections.join("\n\n"));
    return deferredHints.augmentSystemPrompt(withSections, plan);
  }

  function currentSkillSection(): string {
    return planSkillExposure({
      mounts: skillMounts,
      loadedSkillIds: currentWindowLoadedSkills,
      config: skillConfig,
      model,
    }).systemSection;
  }

  const initialPlan = planTools();
  let lastDeferredHintKey = deferredHints.initialDeferredHintKey(initialPlan);
  const bootstrapTurnMessages = deferredHints.bootstrapTurnMessages(initialPlan);
  const metadata = (ctx.agent.metadata ?? {}) as Record<string, unknown>;
  const triggerTokens = resolveCompactionTriggerInputTokens(model, ctx.agent, metadata);

  return {
    initialTools: initialPlan.exposed,
    systemPrompt: assembleSystemPrompt(initialPlan, skillPlan.systemSection),
    bootstrapTurnMessages,
    getState: () => ({
      loadedToolNames: [...loadedTools],
      loadedSkillIds: [...loadedSkills],
    }),
    attach(agent: Agent) {
      agent.prepareRequest = async ({ context }) => {
        const plan = planTools();
        const skillSection = currentSkillSection();
        const staticPrompt = assembleSystemPrompt(plan, skillSection);
        const liveEvents = ctx.runtime.history.getEvents();
        const nonSystemMessages = context.messages.filter(
          (msg) => (msg as { role?: string }).role !== "system",
        );
        const usage = measureContextWindowUsage({
          events: liveEvents,
          messages: nonSystemMessages as Parameters<typeof measureContextWindowUsage>[0]["messages"],
          systemPrompt: staticPrompt,
          tools: plan.exposed,
          model,
          triggerTokens,
        });
        const usageHint = contextWindowPolicy.buildUsageHint?.({
          usage,
          events: liveEvents,
          config: reassemblyConfig,
        });
        const nextSystemPrompt = usageHint
          ? assembleSystemPrompt(plan, skillSection, usageHint)
          : staticPrompt;
        return {
          context: {
            ...context,
            tools: plan.exposed,
            systemPrompt: nextSystemPrompt,
            messages: syncSystemPromptMessage(context.messages, nextSystemPrompt),
          },
        };
      };

      agent.prepareNextTurnWithContext = async (turnContext) => {
        const plan = planTools();
        const nextSystemPrompt = assembleSystemPrompt(plan, currentSkillSection());
        const baseContext = {
          ...turnContext.context,
          tools: plan.exposed,
          systemPrompt: nextSystemPrompt,
          messages: syncSystemPromptMessage(turnContext.context.messages, nextSystemPrompt),
        };
        const turnHints = deferredHints.prepareNextTurn(plan, lastDeferredHintKey);
        lastDeferredHintKey = turnHints.nextDeferredHintKey;
        if (!turnHints.messages || turnHints.messages.length === 0) {
          return { context: baseContext };
        }
        return {
          context: baseContext,
          messages: turnHints.messages,
        };
      };
    },
  };
}

/** @alias createPiToolAssembly — Pi harness assembly (tools + skills). */
export const createPiAssembly = createPiToolAssembly;
