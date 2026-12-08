import {
  assertRuntimeAgentSnapshot,
  buildTools,
  CODEMODE_TOOL_NAME,
  disposeTools,
  resolveProxiedToolCall,
} from "@open-managed-agents/agent-harness";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { Environment } from "@open-managed-agents/domain/environments";
import { toEnvironmentConfig } from "@open-managed-agents/environments-store";
import { encodeRuntimeAgentSnapshot } from "@open-managed-agents/managed-agents-adapters-runtime";
import { cfWorkersAiToMarkdown } from "@open-managed-agents/markdown";
import {
  SqlSessionEnvironmentSource,
  SqlSessionSource,
  SqlToolRequestStore,
} from "@open-managed-agents/managed-agents-adapters-sql";
import { createNoEnvironmentSandbox } from "@open-managed-agents/sandbox";
import { getCfServicesForTenant, buildCfTenantDbProvider } from "@open-managed-agents/services";
import {
  classifyToolExecutionPlane,
  DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS,
  HOST_IO_TOOL_NAMES,
  isHostIoToolName,
  MCP_TOOL_NAME_PREFIX,
  ToolRequestWorker,
  type ToolRequest,
} from "@open-managed-agents/session-runtime-contract";
import type { Env, HostToolQueueMessage } from "@open-managed-agents/shared";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { CloudflareSandbox } from "./sandbox";
import { toCfToolResultContentBlocks } from "./tool-dispatch-worker";

const HOST_TOOL_WORKER_POLL_LIMIT = 4;
const HOST_TOOL_WORKER_MAX_CONCURRENCY = 4;
const HOST_TOOL_WORKER_LEASE_TTL_MS = 60_000;
const HOST_TOOL_WORKER_LOCK_TIMEOUT_MS = 60_000;
const MAX_DRAIN_TICKS = 64;

function sessionDoStub(env: Env, msg: Pick<HostToolQueueMessage, "workspaceId" | "sessionId" | "doNameKind">): DurableObjectStub | null {
  if (!env.SESSION_DO) return null;
  const doName = msg.doNameKind === "legacy"
    ? msg.sessionId
    : JSON.stringify([msg.workspaceId, msg.sessionId]);
  return env.SESSION_DO.get(env.SESSION_DO.idFromName(doName));
}

async function publishHostToolResultToDo(env: Env, msg: HostToolQueueMessage, request: ToolRequest): Promise<void> {
  if (!request.result) return;
  const stub = sessionDoStub(env, msg);
  if (!stub) {
    throw new Error("SESSION_DO binding unavailable for HOST_TOOL_QUEUE publication");
  }
  const threadId = request.sessionThreadId ?? "sthr_primary";
  const event = {
    id: `tool-result:${request.id}`,
    type: "user.tool_result",
    tool_use_id: request.toolUseId,
    content: toCfToolResultContentBlocks(request.result.content),
    is_error: request.result.isError,
    ...(request.result.outcome !== undefined ? { outcome: request.result.outcome } : {}),
    ...(threadId !== "sthr_primary" ? { session_thread_id: threadId } : {}),
  };
  const response = await stub.fetch(
    new Request("https://internal/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  if (response.ok) return;
  const detail = await response.text().catch(() => "");
  if (response.status === 400 || response.status === 409) {
    console.warn(
      `[host_tool_queue] terminal SessionDO /event response (${response.status}) for request ${request.id}: ${detail}`,
    );
    return;
  }
  throw new Error(`SessionDO /event failed (${response.status}): ${detail}`);
}

export interface HostToolRuntimeEnvironmentConfig {
  type?: string;
  networking?: {
    type?: string;
    allowed_hosts?: string[];
    allow_mcp_servers?: boolean;
    allow_package_managers?: boolean;
  };
}

/**
 * Convert a camelCase domain `Environment` to the snake_case runtime
 * `environmentConfig` shape expected by `@open-managed-agents/agent-harness`.
 */
export function mapManagedEnvironmentToHostToolConfig(
  environment: Environment | null | undefined,
): HostToolRuntimeEnvironmentConfig | undefined {
  if (!environment?.config) return undefined;
  if (environment.config.type !== "cloud") {
    return { type: environment.config.type };
  }
  const net = environment.config.networking;
  return {
    type: "cloud",
    networking:
      net?.type === "limited"
        ? {
            type: "limited",
            allowed_hosts: [...(net.allowedHosts ?? [])],
            allow_mcp_servers: net.allowMcpServers,
            allow_package_managers: net.allowPackageManagers,
          }
        : { type: "unrestricted" },
  };
}

/**
 * Drain all eligible `host_io` (`web_search`, `web_fetch`, `codemode`, `mcp_invoke`, `mcp__*`)
 * durable tool requests for one Session outside `SessionDO` and outside the sandbox container.
 */
export async function drainHostIoToolsForSession(
  env: Env,
  msg: HostToolQueueMessage,
): Promise<{ didWork: boolean; remainingOtherPlanes: boolean }> {
  const db = await buildCfTenantDbProvider(env).resolve(msg.workspaceId);
  const sql = new CfD1SqlClient(db);
  const store = new SqlToolRequestStore(sql, { dialect: "sqlite" });

  const managed = await new SqlSessionSource(sql).find({
    workspaceId: msg.workspaceId,
    sessionId: msg.sessionId,
  });
  let agent: AgentConfig;
  let environmentId: string | null = null;
  let environmentConfig: HostToolRuntimeEnvironmentConfig | undefined;
  let envType: string | undefined;

  if (managed !== null) {
    if (managed.archivedAt !== null) {
      return { didWork: false, remainingOtherPlanes: false };
    }
    agent = encodeRuntimeAgentSnapshot(managed.agent, managed) as unknown as AgentConfig;
    environmentId = managed.environmentId;
    const managedEnv = managed.environmentId
      ? await new SqlSessionEnvironmentSource(sql)
        .find({ workspaceId: msg.workspaceId, environmentId: managed.environmentId })
        .catch(() => null)
      : null;
    environmentConfig = mapManagedEnvironmentToHostToolConfig(managedEnv);
    envType = environmentConfig?.type;
  } else {
    const services = await getCfServicesForTenant(env, msg.workspaceId);
    const session = await services.sessions.get({
      tenantId: msg.workspaceId,
      sessionId: msg.sessionId,
    });
    if (!session || session.archived_at != null || !session.agent_snapshot) {
      return { didWork: false, remainingOtherPlanes: false };
    }
    assertRuntimeAgentSnapshot(session.agent_snapshot);
    agent = session.agent_snapshot;
    environmentId = session.environment_id;
    const envRow = session.environment_id
      ? await services.environments
        .get({ tenantId: msg.workspaceId, environmentId: session.environment_id })
        .catch(() => null)
      : null;
    const envConfig = envRow ? toEnvironmentConfig(envRow) : null;
    environmentConfig = envConfig?.config;
    envType = (envConfig as { type?: string } | null)?.type;
  }
  assertRuntimeAgentSnapshot(agent);

  const isNoEnv = !environmentId
    || environmentId === "none"
    || environmentId === "env-none"
    || envType === "none";
  // Lazy container wrapper: never starts or contacts the container unless
  // `web_fetch` offloads >5KB markdown or `codemode` accesses container files.
  const sandbox = isNoEnv
    ? createNoEnvironmentSandbox()
    : new CloudflareSandbox(env, msg.sandboxId ?? msg.sessionId);

  const worker = new ToolRequestWorker({
    store,
    workerId: `cf-host-queue:${msg.sessionId}`,
    leaseTtlMs: HOST_TOOL_WORKER_LEASE_TTL_MS,
    pollLimit: HOST_TOOL_WORKER_POLL_LIMIT,
    maxSessionConcurrency: HOST_TOOL_WORKER_MAX_CONCURRENCY,
    maxAttempts: DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS,
    resourceLockTimeoutMs: HOST_TOOL_WORKER_LOCK_TIMEOUT_MS,
    pollIntervalMs: 1,
    execute: async (request, signal) => {
      const target = resolveProxiedToolCall(request.toolName, request.args);
      if (!isHostIoToolName(target.toolName)) {
        return {
          status: "failed",
          isError: true,
          content: `Tool "${target.toolName}" is not permitted in HOST_TOOL_QUEUE consumer`,
        };
      }
      const attachMcp = target.toolName === CODEMODE_TOOL_NAME
        || target.toolName === "mcp_invoke"
        || target.toolName.startsWith("mcp__");
      const effectiveAgent = attachMcp ? agent : { ...agent, mcp_servers: [] };
      const tools = await buildTools(effectiveAgent, sandbox, {
        TAVILY_API_KEY: env.TAVILY_API_KEY,
        toMarkdown: cfWorkersAiToMarkdown(env.AI),
        environmentConfig,
        ...(attachMcp ? { mcpBinding: env.MAIN_MCP } : {}),
        tenantId: msg.workspaceId,
        sessionId: msg.sessionId,
        codeMode: env.CODEMODE_SANDBOX
          ? {
              remote: () => env.CODEMODE_SANDBOX!.getByName(msg.sessionId) as never,
              interruptBudget: 100_000,
              timeoutMs: 300_000,
              memoryLimitBytes: 32 * 1024 * 1024,
            }
          : undefined,
      }, { enforcePermissions: false, targetToolName: target.toolName });
      try {
        const tool = tools[target.toolName];
        if (!tool?.execute) {
          throw new Error(`Host I/O tool ${target.toolName} is not executable`);
        }
        const value = await tool.execute(target.args, {
          toolCallId: request.toolUseId,
          messages: [],
          abortSignal: signal,
        });
        return { status: "succeeded", content: value, isError: false };
      } catch (error) {
        if (signal.aborted) throw error;
        const dispatchedUnknown = error !== null && typeof error === "object"
          && "outcome" in error && (error as { outcome?: unknown }).outcome === "dispatched_unknown";
        return {
          status: "failed",
          isError: true,
          ...(dispatchedUnknown ? { outcome: "dispatched_unknown" as const } : {}),
          content: error instanceof Error ? error.message : String(error),
        };
      } finally {
        await disposeTools(tools);
      }
    },
    onCompleted: (request) => publishHostToolResultToDo(env, msg, request),
  });

  const abortController = new AbortController();
  const scope = {
    workspaceId: msg.workspaceId,
    sessionId: msg.sessionId,
    toolNames: HOST_IO_TOOL_NAMES,
    toolNamePrefixes: [MCP_TOOL_NAME_PREFIX],
  };

  let didWork = false;
  let tick = 0;
  for (; tick < MAX_DRAIN_TICKS; tick += 1) {
    const tickWorked = await worker.runOnce(abortController.signal, scope);
    if (!tickWorked) break;
    didWork = true;
  }
  await worker.drainPublishable({ workspaceId: msg.workspaceId, sessionId: msg.sessionId });

  const remaining = await sql
    .prepare(
      `SELECT tool_name, session_thread_id
         FROM managed_tool_requests
        WHERE workspace_id = ? AND session_id = ? AND state = 'queued'`,
    )
    .bind(msg.workspaceId, msg.sessionId)
    .all<{ tool_name: string; session_thread_id: string | null }>();
  const rows = remaining.results ?? [];
  const remainingOtherPlanes = rows.some((row) => classifyToolExecutionPlane(row.tool_name) !== "host_io");
  const remainingHostIo = rows.some((row) => classifyToolExecutionPlane(row.tool_name) === "host_io");

  if (tick >= MAX_DRAIN_TICKS && remainingHostIo && env.HOST_TOOL_QUEUE) {
    await env.HOST_TOOL_QUEUE.send(msg).catch(() => undefined);
  }
  if (remainingOtherPlanes) {
    const stub = sessionDoStub(env, msg);
    if (stub) {
      await stub.fetch(
        new Request("https://internal/__internal/tool-requests/wake", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "host_io_drained" }),
        }),
      ).catch(() => undefined);
    }
  }
  return { didWork, remainingOtherPlanes };
}

/** Cloudflare Queue batch handler for `HOST_TOOL_QUEUE`. Groups duplicate per-session triggers. */
export async function handleHostToolQueueBatch(
  batch: MessageBatch<HostToolQueueMessage>,
  env: Env,
): Promise<void> {
  const bySession = new Map<string, Message<HostToolQueueMessage>[]>();
  for (const message of batch.messages) {
    const key = `${message.body.workspaceId}:${message.body.sessionId}`;
    let group = bySession.get(key);
    if (!group) {
      group = [];
      bySession.set(key, group);
    }
    group.push(message);
  }

  for (const group of bySession.values()) {
    const lead = group[0]!;
    try {
      await drainHostIoToolsForSession(env, lead.body);
      for (const message of group) message.ack();
    } catch (error) {
      console.error("[host_tool_queue] session drain failed", error);
      for (const message of group) message.retry();
    }
  }
}
