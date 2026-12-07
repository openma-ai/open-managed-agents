/**
 * Cloudflare `SessionDO` Subagent Orchestration Port.
 *
 * Implements `@open-managed-agents/session-subagents` host ports (agent snapshot
 * lookup, admission check, DO `threads` row persistence, Cloudflare wire events,
 * and shared-sandbox child harness turn execution).
 */

import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import {
  buildTools,
  composeSystemPrompt,
  createDispatcherForbiddenSandbox,
  createPiModelRuntime,
  delegationCredentials,
  disposeTools,
  getSkillFiles,
  InMemoryHistory,
  mainModelToolOptions,
  mountSkillFiles,
  resolveHarness,
  resolvePinnedSubagent,
  resolveRuntimeSkillFiles,
  resolveSubagentSkillReminders,
  toAiSdkLanguageModel,
  type CodemodeRuntime,
  type FileResolver,
  type HarnessContext,
  type HarnessInterface,
  type HistoryStore,
  type ResolvedModelCardCredentials,
  type SandboxExecutor,
} from "@open-managed-agents/agent-harness";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { BrowserHarness } from "@open-managed-agents/browser-harness";
import type { SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import { cfWorkersAiToMarkdown } from "@open-managed-agents/markdown";
import {
  reportModelSpanUsage,
  reportSessionUsage,
  type SessionUsageMeter,
  type SessionUsageReport,
} from "@open-managed-agents/managed-agents-application";
import { withSandboxExecutionGuard, workspaceRootOf } from "@open-managed-agents/sandbox";
import type { PortsSessionSandbox } from "@open-managed-agents/session-runtime";
import type { ToolDispatcherPort } from "@open-managed-agents/session-runtime-contract";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import { SessionSubagents, type SubagentTurnInput, type SubagentTurnResult } from "@open-managed-agents/session-subagents";
import {
  admitViaSessionAdmissionHook,
  generateEventId,
  logWarn,
  SessionAdmissionDeniedError,
  type Env,
  type EnvironmentConfig,
  type MonotonicClock,
  type SessionEvent,
  type UserMessageEvent,
  type AgentMessageEvent,
} from "@open-managed-agents/shared";
import type { LanguageModel } from "ai";
import type { TransientDeltaStreamSink } from "../session-do-control-plane";
import { cloudflareSubagentThreadId, cloudflareSubagentWireEvents } from "../subagents";
import type { SessionState } from "./types";

export interface SessionDoSubagentPort {
  readonly env: Env;
  readonly sql: SqlStorage;
  readonly state: SessionState;
  readonly processedClock: MonotonicClock;
  readonly threads: Map<string, { agentId: string; agentConfig: AgentConfig }>;
  readonly executionParentLane: Map<string, string>;
  readonly threadAbortControllers: Map<string, AbortController>;
  readonly executionFences: Map<string, SessionExecutionFence>;
  readonly portsSandbox: PortsSessionSandbox<unknown> | null;
  readonly activeBudgetGate: SessionBudgetGate | null;
  readonly usageMeter: SessionUsageMeter;
  getEnvConfig(envId: string): Promise<EnvironmentConfig | null>;
  broadcastEvent(event: SessionEvent): void;
  persistAndBroadcastEvent(event: SessionEvent, threadId?: string, executionFence?: SessionExecutionFence): void;
  fanOutToHooks(event: SessionEvent): void;
  resolveAuxModel(agent: AgentConfig): Promise<{
    model: LanguageModel;
    modelInfo: { model_id: string };
    providerOptions?: SharedV3ProviderOptions;
  } | null>;
  resolveModelCardCredentials(handle: string): Promise<ResolvedModelCardCredentials>;
  codemodeRuntime(): CodemodeRuntime | undefined;
  getBrowserHarness(): BrowserHarness | null;
  buildFileFetcher(tenantId: string | undefined): FileResolver | undefined;
  publishSessionUsage(
    report: SessionUsageReport,
    history: HistoryStore,
    executionFence: SessionExecutionFence | undefined,
    threadId?: string,
  ): void;
  buildStreamRuntimeMethods(threadId?: string, executionFence?: SessionExecutionFence): TransientDeltaStreamSink;
  toolDispatcher(threadId: string, options?: { parkAfterEnqueue?: boolean }): ToolDispatcherPort | undefined;
  runSubAgent(
    agentId: string,
    message: string,
    parentHistory: HistoryStore,
    sandbox: SandboxExecutor,
    parentThreadId?: string,
    parentSignal?: AbortSignal,
  ): Promise<string>;
}

/**
 * Run a sub-agent within the same session on a dedicated logical thread row.
 */
export async function runSessionDoSubAgent(
  port: SessionDoSubagentPort,
  agentId: string,
  message: string,
  parentHistory: HistoryStore,
  sandbox: SandboxExecutor,
  parentThreadId: string = "sthr_primary",
  parentSignal?: AbortSignal,
): Promise<string> {
  const parentConfig = parentThreadId === "sthr_primary"
    ? port.state.agent_snapshot
    : port.threads.get(parentThreadId)?.agentConfig;
  if (!parentConfig) throw new Error("Pinned parent agent snapshot is unavailable");

  const subagents = new SessionSubagents<AgentConfig>({
    parentThreadId,
    parentAgentName: parentConfig.name,
    abortSignal: parentSignal ?? new AbortController().signal,
    resolveAgent: async (request) => {
      const agent = resolvePinnedSubagent(parentConfig, request.agentId ?? "general");
      return { agentId: request.agentId ?? "general", agentName: agent.name, agent };
    },
    admission: {
      admit: async ({ agent }) => {
        const environment = port.state.environment_id
          ? await port.getEnvConfig(port.state.environment_id)
          : null;
        const decision = await admitViaSessionAdmissionHook(port.env.SESSION_ADMISSION, {
          kind: "thread_start",
          workspaceId: port.state.tenant_id,
          sessionId: port.state.session_id,
          agentId: agent.id,
          environmentId: port.state.environment_id,
          isLocalRuntime: agent.runtime_binding != null || environment?.config?.type === "self_hosted",
        });
        if (decision.type === "denied") throw new SessionAdmissionDeniedError(decision.status, decision.body);
      },
    },
    threads: {
      insert: async (thread) => {
        port.executionParentLane.set(thread.id, thread.parentThreadId);
        port.threads.set(thread.id, { agentId: thread.agentId, agentConfig: thread.agent });
        port.sql.exec(
          `INSERT OR IGNORE INTO threads (id, agent_id, agent_name, parent_thread_id, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          thread.id,
          thread.agentId,
          thread.agentName,
          thread.parentThreadId,
          Date.now(),
        );
        return thread;
      },
      find: async () => null,
    },
    events: {
      emit: async (event) => {
        try {
          for (const wire of cloudflareSubagentWireEvents(event)) {
            parentHistory.append(wire);
            port.broadcastEvent(wire);
          }
        } catch (error) {
          if (event.type !== "thread_idle") throw error;
        } finally {
          if (event.type === "thread_idle") port.executionParentLane.delete(event.threadId);
        }
      },
    },
    turns: { run: (input) => runSubAgentTurn(port, input, parentHistory, sandbox) },
    ids: { threadId: cloudflareSubagentThreadId, messageId: () => `sevt_${generateEventId()}` },
  });
  return subagents.delegate({ agentId, message });
}

/** One child harness turn on the shared sandbox (`session-subagents` turn Port). */
async function runSubAgentTurn(
  port: SessionDoSubagentPort,
  input: SubagentTurnInput<AgentConfig>,
  parentHistory: HistoryStore,
  sandbox: SandboxExecutor,
): Promise<SubagentTurnResult> {
  const threadId = input.thread.id;
  const parentThreadId = input.thread.parentThreadId;
  const subAgent = input.thread.agent;
  const subEnvironment = port.state.environment_id
    ? await port.getEnvConfig(port.state.environment_id)
    : null;

  const subHistory = new InMemoryHistory(port.processedClock);
  const userMsg: UserMessageEvent = {
    type: "user.message",
    content: [{ type: "text", text: input.message?.text ?? "" }],
  };
  subHistory.append(userMsg);

  let harness: HarnessInterface;
  let resolvedHarnessName = subAgent.harness || "default";
  try {
    harness = resolveHarness(resolvedHarnessName);
  } catch (err) {
    logWarn(
      { op: "session_do.subagent.harness_resolve", session_id: port.state.session_id, agent_id: subAgent.id, requested: subAgent.harness, err },
      "sub-agent harness unknown; falling back to default",
    );
    resolvedHarnessName = "default";
    harness = resolveHarness(resolvedHarnessName);
  }

  const abortController = input.abortController;
  port.threadAbortControllers.set(threadId, abortController);
  const childSandbox = withSandboxExecutionGuard(sandbox, {
    signal: abortController.signal,
  });

  const childSignal: AbortSignal | undefined = abortController.signal;
  const subAuxResolved = await port.resolveAuxModel(subAgent);
  const subModelId = typeof subAgent.model === "string" ? subAgent.model : subAgent.model?.id;
  if (!subModelId) throw new Error("Incomplete runtime agent snapshot: missing model");
  const subCreds = await port.resolveModelCardCredentials(subModelId);
  const subPiRuntime = createPiModelRuntime({
    model: subCreds.model,
    apiKey: subCreds.apiKey,
    provider: subCreds.provider,
    baseURL: subCreds.baseURL,
    customHeaders: subCreds.customHeaders,
    piConfig: subCreds.piConfig,
    providerOptions:
      typeof subAgent.model !== "string" &&
      subAgent.model.provider_options?.pi &&
      typeof subAgent.model.provider_options.pi === "object" &&
      !Array.isArray(subAgent.model.provider_options.pi)
        ? subAgent.model.provider_options.pi as Record<string, unknown>
        : undefined,
    thinkingLevel: typeof subAgent.model === "string" ? undefined : subAgent.model.effort,
    speed: typeof subAgent.model === "string" ? undefined : subAgent.model.speed,
  });
  const subModel = toAiSdkLanguageModel(subPiRuntime);
  const subDispatcherSandbox = (subAgent.harness || "default") === "acp-sandbox" || port.portsSandbox === null
    ? childSandbox
    : createDispatcherForbiddenSandbox(await workspaceRootOf(childSandbox));
  const subTools = await buildTools(subAgent, subDispatcherSandbox, {
    ...delegationCredentials(subCreds),
    TAVILY_API_KEY: port.env.TAVILY_API_KEY,
    toMarkdown: cfWorkersAiToMarkdown(port.env.AI),
    environmentConfig: subEnvironment?.config,
    mcpBinding: port.env.MAIN_MCP,
    tenantId: port.state.tenant_id,
    sessionId: port.state.session_id,
    codeMode: port.codemodeRuntime(),
    browser: port.getBrowserHarness() ?? undefined,
    auxModel: subAuxResolved?.model,
    auxModelInfo: subAuxResolved?.modelInfo,
    auxProviderOptions: subAuxResolved?.providerOptions,
    ...mainModelToolOptions(subModel, subModelId, typeof subAgent.model !== "string" ? subAgent.model.provider_options : undefined),
    broadcastEvent: (event) => port.persistAndBroadcastEvent(
      event,
      parentThreadId,
      port.executionFences.get(parentThreadId),
    ),
    delegateToAgent: async (nestedAgentId: string, nestedMessage: string) =>
      port.runSubAgent(nestedAgentId, nestedMessage, parentHistory, childSandbox, threadId, childSignal),
  });

  const skillBinding = port.env.MAIN_MCP;
  const subSkillFiles = await resolveRuntimeSkillFiles(
    subAgent,
    skillBinding?.resolveManagedSkillVersion
      ? { resolveManagedSkillVersion: (req) => skillBinding.resolveManagedSkillVersion!({ tenantId: port.state.tenant_id, ...req }) }
      : undefined,
    port.env.CONFIG_KV ? () => getSkillFiles(subAgent.skills ?? [], port.env.CONFIG_KV!, port.env.FILES_BUCKET, port.state.tenant_id) : undefined,
  );
  const subSkillReminders = await resolveSubagentSkillReminders(subAgent, undefined, subSkillFiles);
  await mountSkillFiles(childSandbox, subSkillFiles);

  const subCtx: HarnessContext = {
    agent: subAgent,
    userMessage: userMsg,
    tools: subTools,
    model: subModel,
    pi: subPiRuntime,
    budget: port.activeBudgetGate,
    systemPrompt: composeSystemPrompt(subAgent.system || "", subSkillReminders),
    platformReminders: subSkillReminders,
    session_id: port.state.session_id,
    tenant_id: port.state.tenant_id,
    fileFetcher: port.buildFileFetcher(port.state.tenant_id),
    env: {
      ...delegationCredentials(subCreds),
      ANTHROPIC_MODEL: port.env.ANTHROPIC_MODEL,
      TAVILY_API_KEY: port.env.TAVILY_API_KEY,
      ...(port.env.LLM_LOGS_DISABLED === "1"
        ? {}
        : {
            llmLog: {
              tenant_id: port.state.tenant_id,
              session_id: port.state.session_id,
              objectStore: port.env.FILES_BUCKET ?? null,
            },
          }),
      delegateToAgent: async (nestedAgentId: string, nestedMessage: string) =>
        port.runSubAgent(nestedAgentId, nestedMessage, parentHistory, childSandbox, threadId, childSignal),
    },
    runtime: {
      history: subHistory,
      sandbox: subDispatcherSandbox,
      broadcast: (event) => {
        subHistory.append(event);
        const taggedEvent = { ...event, session_thread_id: threadId };
        parentHistory.append(taggedEvent);
        port.broadcastEvent(taggedEvent);
        port.fanOutToHooks(taggedEvent);
        const cacheUsage = reportModelSpanUsage(port.usageMeter, threadId, taggedEvent, port.activeBudgetGate);
        if (cacheUsage !== null) {
          port.publishSessionUsage(cacheUsage, parentHistory, port.executionFences.get(parentThreadId), threadId);
        }
      },
      ...port.buildStreamRuntimeMethods(
        threadId,
        port.executionFences.get(parentThreadId),
      ),
      reportUsage: async (input_tokens: number, output_tokens: number) => {
        port.publishSessionUsage(
          reportSessionUsage(port.usageMeter, threadId, { input_tokens, output_tokens }, port.activeBudgetGate),
          parentHistory,
          port.executionFences.get(parentThreadId),
          threadId,
        );
      },
      toolDispatcher: port.toolDispatcher(threadId, { parkAfterEnqueue: false }),
      abortSignal: abortController.signal,
      keepAliveWhile: <T>(fn: () => Promise<T>) => fn(),
    },
  };

  try {
    await harness.run(subCtx);
    return {
      agentMessages: subHistory.getEvents()
        .filter((e: SessionEvent) => e.type === "agent.message")
        .map((e: SessionEvent) => (e as AgentMessageEvent).content?.map((b) => b.type === "text" ? b.text : "").join("") || ""),
    };
  } finally {
    await disposeTools(subTools);
    if (port.threadAbortControllers.get(threadId) === abortController) {
      port.threadAbortControllers.delete(threadId);
    }
  }
}
