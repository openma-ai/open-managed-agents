/**
 * Cloudflare `SessionDO` Sandbox Lifecycle & Managed Memory Sync Port.
 *
 * Isolates container creation, lazy warmup + recycle detection proxy, execution
 * fencing wrappers for sandbox and DO history, Cloudflare Browser Rendering
 * harness lifecycle, environment package installation, resource mounting, and
 * fenced Managed Memory synchronization.
 */

import type { HistoryStore, SandboxExecutor } from "@open-managed-agents/agent-harness";
import { extractMcpServerHosts, extractRepositoryChannelHosts } from "@open-managed-agents/domain/networking";
import type { BrowserBillingHook, BrowserHarness, BrowserSession } from "@open-managed-agents/browser-harness";
import { createCfBrowserHarness } from "@open-managed-agents/browser-harness/cf";
import {
  SESSION_OUTPUTS_PATH,
  sessionResourceEnvironment,
  type SessionMemoryResourceFact,
} from "@open-managed-agents/runtime-resource-contract";
import {
  ensureEnvironmentPackages,
  environmentCommandPath,
  SandboxGoneError,
  supportsSessionOutputMount,
  withSandboxExecutionGuard,
} from "@open-managed-agents/sandbox";
import {
  mountSessionResources,
  SessionSandboxFenceLostError,
  sessionSandboxWarningEvent,
  type PortsSessionSandbox,
  type SessionSandboxRuntime,
} from "@open-managed-agents/session-runtime";
import {
  SessionExecutionLostError,
  type SessionExecutionFence,
} from "@open-managed-agents/session-runtime-contract/coordination";
import { asWireEvents } from "@open-managed-agents/session-runtime-contract/requires-action";
import { shouldAppendWorkerAgentResult } from "@open-managed-agents/session-runtime-contract/worker-continuation";
import {
  classifyExternalError,
  logWarn,
  type CredentialConfig,
  type Env,
  type EnvironmentConfig,
  type SessionEvent,
} from "@open-managed-agents/shared";
import { applyCapCliPlaceholderEnvironment, attachCapBootstrapFiles } from "../cap-placeholder-env";
import { applyCloudflareEnvironmentPlainEnv } from "../environment-plain-env";
import type { SandboxExecutionFence } from "../cloudflare-session-sandbox";
import {
  installGhCli,
  loadManagedSessionResources,
  proxiedRepositoryAccess,
} from "../managed-session-resources";
import { createSandboxIdleAlarm, type IdleAlarmSchedulerPort } from "../sandbox-idle-alarm";
import type { SessionProjectionDoIndex } from "../session-projection-do";
import { createSessionSandbox } from "../session-sandbox-adapters";
import { SqliteHistory } from "../sqlite-history";
import { createSandboxWarmupFailureEvent } from "../warmup-failure-event";
import type { SessionState } from "./types";

export interface SessionDoSandboxPort {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly id: DurableObjectId;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly state: SessionState;
  readonly idleScheduler: IdleAlarmSchedulerPort;
  readonly executionFences: Map<string, SessionExecutionFence>;
  readonly projectionIndex: SessionProjectionDoIndex | undefined;
  portsSandbox: PortsSessionSandbox<unknown> | null;
  sandbox: SandboxExecutor | null;
  wrappedSandbox: SandboxExecutor | null;
  currentWarmupGen: string | null;
  hasWritableManagedMemoryMount: boolean;
  mountedSessionResources: Array<Record<string, unknown> & { type: string }>;
  mountedMemoryFacts: SessionMemoryResourceFact[];
  browserHarness: BrowserHarness | null;
  browserSession: BrowserSession | null;
  sessionSandboxRuntime(): SessionSandboxRuntime;
  activeSandboxFence(): SandboxExecutionFence | undefined;
  isToolWorkerSandboxFenceCurrent?(fence: SandboxExecutionFence): boolean;
  isExecutionFenceCurrent(fence: SessionExecutionFence): boolean;
  toolUseAlreadyAnswered(toolUseId: string, history: HistoryStore): boolean;
  persistAndBroadcastEvent(event: SessionEvent): void;
  broadcastEvent(event: SessionEvent): void;
  getEnvConfig(envId: string): Promise<EnvironmentConfig | null>;
  getVaultCredentials(vaultIds: string[]): Promise<CredentialConfig[]>;
  ensureSandboxCreated(): void;
  warmUpSandbox(): Promise<void>;
  getRawSandbox(): SandboxExecutor;
}

/**
 * Bind provider/container calls to the currently claimed execution fence and AbortSignal.
 */
export function bindSessionDoSandboxToExecution(
  port: SessionDoSandboxPort,
  sandbox: SandboxExecutor,
  signal: AbortSignal | undefined,
  fence: SessionExecutionFence | undefined,
  laneId: string,
): SandboxExecutor {
  if (signal === undefined && fence === undefined) return sandbox;
  const executionId = fence?.executionId;
  const attemptId = fence?.attemptId;
  return withSandboxExecutionGuard(sandbox, {
    signal,
    isValid: fence
      ? () => {
          const current = port.executionFences.get(laneId);
          if (current === undefined) return false;
          if (
            current.executionId !== executionId ||
            current.attemptId !== attemptId
          ) {
            return false;
          }
          return Date.parse(current.expiresAt) > Date.now();
        }
      : undefined,
  });
}

/**
 * Guard the DO-local event log with the active execution fence and deduplicate
 * worker tool results against already-answered tool uses.
 */
export function guardSessionDoHistoryForExecution(
  port: SessionDoSandboxPort,
  history: HistoryStore,
  fence: SessionExecutionFence | undefined,
): HistoryStore {
  if (fence === undefined) return history;
  return {
    getMessages: () => history.getMessages(),
    getEvents: (afterSeq?: number) => history.getEvents(afterSeq),
    append: (event: SessionEvent) => {
      if (!port.isExecutionFenceCurrent(fence)) {
        const error = new Error("session execution fence is no longer valid");
        error.name = "ExecutionFenceLostError";
        throw error;
      }
      if (event.type === "agent.tool_result" || event.type === "agent.mcp_tool_result") {
        const id = (event as unknown as { tool_use_id?: string; mcp_tool_use_id?: string }).tool_use_id
          ?? (event as unknown as { mcp_tool_use_id?: string }).mcp_tool_use_id;
        if (id && port.toolUseAlreadyAnswered(id, history)) {
          const allowWorkerAppend = history instanceof SqliteHistory && port.projectionIndex
            ? port.projectionIndex.shouldAppendWorkerAgentResult(id)
            : shouldAppendWorkerAgentResult(id, asWireEvents(history.getEvents()));
          if (!allowWorkerAppend) return;
        }
      }
      history.append(event);
    },
  };
}

/** Lazily instantiate `portsSandbox`, `sandbox`, and `wrappedSandbox`. */
export function ensureSessionDoSandboxCreated(port: SessionDoSandboxPort): void {
  if (!port.sandbox) {
    port.portsSandbox = createSessionSandbox(port.env.SANDBOX_ADAPTER, {
      env: port.env,
      storage: port.storage,
      sandboxId: port.id.toString().slice(0, 63),
      sandboxImage: port.state.sandbox_image ?? null,
      session: () => ({
        tenantId: port.state.tenant_id,
        environmentId: port.state.environment_id,
        sessionId: port.state.session_id,
        agentId: port.state.agent_id || null,
      }),
      harness: () => port.state.agent_snapshot?.harness ?? null,
      networking: async () => {
        const envId = port.state.environment_id;
        const config = envId ? await port.getEnvConfig(envId) : null;
        return (config?.config as {
          networking?: { type?: string; allowed_hosts?: string[]; allow_mcp_servers?: boolean; allow_package_managers?: boolean };
        } | undefined)?.networking;
      },
      mcpHosts: () => extractMcpServerHosts(port.state.agent_snapshot),
      repositoryChannels: () => extractRepositoryChannelHosts(port.mountedSessionResources),
      fence: () => port.executionFences.values().next().value,
      toolWorkerFence: () => port.activeSandboxFence(),
      isToolWorkerFenceCurrent: (fence) => port.isToolWorkerSandboxFenceCurrent?.(fence) ?? false,
      warn: (message) => {
        try {
          port.persistAndBroadcastEvent(sessionSandboxWarningEvent(message));
        } catch {}
      },
      idleTimer: createSandboxIdleAlarm(port.idleScheduler, "pauseIdleSandbox"),
      waitUntil: (p) => port.waitUntil(p.catch(() => undefined)),
      environmentConfig: async () => (port.state.environment_id ? await port.getEnvConfig(port.state.environment_id) : null),
      acpAgent: () => (port.state.agent_snapshot?.harness === "acp-sandbox" ? port.state.agent_snapshot?.acp?.agent : undefined),
    });
    port.sandbox = port.portsSandbox;
    port.wrappedSandbox = wrapSessionDoSandboxWithLazyWarmup(port, port.sandbox);
  }
}

/**
 * Wrap the raw sandbox executor so "real work" methods ensure warmup and probe
 * `/tmp/.oma-warm` for container recycles before delegating.
 */
export function wrapSessionDoSandboxWithLazyWarmup(
  port: SessionDoSandboxPort,
  raw: SandboxExecutor,
): SandboxExecutor {
  const needsWarm = new Set<string>([
    "exec",
    "startProcess",
    "readFile",
    "writeFile",
    "writeFileBytes",
    "readFileBytes",
    "mountWorkspace",
    "gitCheckout",
  ]);
  const classifyOnly = new Set<string>([
    "createWorkspaceBackup",
    "restoreWorkspaceBackup",
    "snapshotWorkspaceNow",
    "mountSessionOutputs",
  ]);
  const ensureWarm = async (): Promise<void> => {
    if (!port.sessionSandboxRuntime().preparing) {
      await port.warmUpSandbox();
      return;
    }
    await port.sessionSandboxRuntime().preparing;
    let probed: string | null = null;
    try {
      const rawOut = await raw.exec("cat /tmp/.oma-warm 2>/dev/null");
      const m = /^exit=(-?\d+)\n([\s\S]*)$/.exec(rawOut);
      probed = (m && m[1] === "0") ? m[2].trim() : "";
    } catch (err) {
      if (err instanceof SandboxGoneError) {
        port.sessionSandboxRuntime().invalidatePreparation();
        port.currentWarmupGen = null;
        port.hasWritableManagedMemoryMount = false;
        port.mountedMemoryFacts = [];
        port.mountedSessionResources = [];
        throw err;
      }
      probed = null;
    }
    if (probed === port.currentWarmupGen) return;
    logWarn(
      {
        op: "session_do.warmup.recycle_detected",
        session_id: port.state.session_id,
        expected: port.currentWarmupGen,
        got: probed,
      },
      "container marker mismatch — re-warming",
    );
    port.sessionSandboxRuntime().invalidatePreparation();
    port.currentWarmupGen = null;
    port.hasWritableManagedMemoryMount = false;
    port.mountedMemoryFacts = [];
    port.mountedSessionResources = [];
    await port.warmUpSandbox();
  };
  return new Proxy(raw, {
    get: (target, prop, receiver) => {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      const name = prop as string;
      const wantsWarm = needsWarm.has(name);
      const wantsClassify = wantsWarm || classifyOnly.has(name);
      if (!wantsWarm && !wantsClassify) return value.bind(target);
      return async (...args: unknown[]) => {
        if (wantsWarm) await ensureWarm();
        try {
          return await (value as (...a: unknown[]) => unknown).apply(target, args);
        } catch (err) {
          throw classifyExternalError(err);
        }
      };
    },
  }) as SandboxExecutor;
}

/** Lazy-build a per-DO `BrowserHarness` backed by Cloudflare Browser Rendering. */
export function getSessionDoBrowserHarness(port: SessionDoSandboxPort): BrowserHarness | null {
  if (!port.env.BROWSER) return null;
  if (!port.browserHarness) {
    const tenantId = port.state.tenant_id;
    const sessionId = port.state.session_id;
    const agentId = port.state.agent_id || null;
    const hook: BrowserBillingHook | null = tenantId && sessionId
      ? {
          tenantId,
          sessionId,
          agentId,
          onClose: async (elapsedSeconds: number) => {
            try {
              const { getCfServicesForTenant } = await import("@open-managed-agents/services");
              const services = await getCfServicesForTenant(port.env, tenantId);
              await services.usage.recordUsage({
                tenantId,
                sessionId,
                agentId,
                kind: "browser_active_seconds",
                value: elapsedSeconds,
              });
              console.log(
                `[session_do] usage emit browser_active_seconds=${elapsedSeconds} session=${sessionId.slice(0, 12)}`,
              );
            } catch (err) {
              console.error(
                `[session_do] browser usage emit failed: ${(err as Error).message ?? err}`,
              );
            }
          },
        }
      : null;
    const inner = createCfBrowserHarness(
      port.env.BROWSER as unknown as { fetch: typeof fetch },
    );
    port.browserHarness = {
      launch: async () => {
        if (!port.browserSession) {
          port.browserSession = await inner.launch({ hook });
        }
        return port.browserSession;
      },
    };
  }
  return port.browserHarness;
}

/** Prepare the session sandbox: attach/resume, install packages, mount outputs/resources & cap CLI env. */
export async function doWarmUpSessionDoSandbox(port: SessionDoSandboxPort): Promise<void> {
  try {
    const sandbox = port.getRawSandbox();
    const sessionId = port.state.session_id;

    port.currentWarmupGen = await port.portsSandbox!.prepare();

    const envId = port.state.environment_id;
    const environmentConfig = envId ? await port.getEnvConfig(envId) : null;
    const imagePathHandled = false;

    if (envId && !imagePathHandled) {
      const pkgs = environmentConfig?.config?.packages;
      if (pkgs) {
        const result = await ensureEnvironmentPackages(
          { exec: (cmd: string, timeout?: number) => sandbox.exec(cmd, timeout) },
          pkgs,
          (event) => {
            if (event.kind === "step") {
              console.log(`[setup-on-warmup] step=${event.step}${event.reason ? ` reason=${event.reason}` : ""}`);
            } else {
              console.log(`[setup-on-warmup] done path=${event.path} duration_ms=${event.durationMs}`);
            }
          },
        );
        if (result.error) {
          throw new Error(
            `Environment setup failed at ${result.path}: ${result.error}`,
          );
        } else {
          port.portsSandbox!.environmentPrepared();
        }
      }
    }

    await sandbox.setEnvVars?.({
      PATH: await environmentCommandPath({
        exec: (cmd: string, timeout?: number) => sandbox.exec(cmd, timeout),
      }),
    });

    if (port.state.session_id && port.state.tenant_id) {
      if (!supportsSessionOutputMount(sandbox)) {
        throw new Error(
          "Session outputs are enabled but the sandbox has no output mount capability",
        );
      }
      await sandbox.mountSessionOutputs({
        tenantId: port.state.tenant_id,
        sessionId: port.state.session_id,
      });
      if (sandbox.setEnvVars === undefined) {
        throw new Error(
          "Session outputs are mounted but the sandbox cannot publish their environment contract",
        );
      }
      await sandbox.setEnvVars(sessionResourceEnvironment({ memoryStores: [], outputs: { path: SESSION_OUTPUTS_PATH } }));
    }

    if (sessionId) {
      const source = port.env.MAIN_MCP;
      if (source === undefined) {
        throw new Error(
          "Managed Session input source service binding is unavailable",
        );
      }
      const loaded = await loadManagedSessionResources(source, {
        tenantId: port.state.tenant_id,
        sessionId,
        runtimeGeneration: port.currentWarmupGen,
      });
      const resources = loaded.resources;
      port.mountedSessionResources = resources;
      port.hasWritableManagedMemoryMount = resources.some((resource) =>
        resource.type === "memory_store" && resource.access !== "read_only"
      );

      if (resources.length) {
        port.mountedMemoryFacts = await mountSessionResources(sandbox, resources, {
          downloadFile: async (fileId) => (await loaded.fileSource.downloadFile(fileId)).content,
          repositories: proxiedRepositoryAccess(sandbox),
          memoryStores: { mode: "native" },
          afterRepositories: () => installGhCli(sandbox),
        });
      }
    }

    await applyCloudflareEnvironmentPlainEnv(sandbox, environmentConfig?._oma?.env);

    await applyCapCliPlaceholderEnvironment({
      source: port.env.MAIN_MCP,
      tenantId: port.state.tenant_id,
      sessionId: port.state.session_id,
      sandbox,
      legacy: async () => {
        const vaultIds = port.state.vault_ids;
        if (vaultIds.length && sandbox.setEnvVars) {
          try {
            const { builtinSpecs, createSpecRegistry } = await import("@open-managed-agents/cap");
            const registry = createSpecRegistry(builtinSpecs);
            const sentinelEnv: Record<string, string> = {};
            const creds = await port.getVaultCredentials(vaultIds);
            for (const cred of creds) {
              if (cred.auth?.type !== "cap_cli" || !cred.auth.cli_id) continue;
              const spec = registry.byCliId(cred.auth.cli_id);
              if (!spec?.bootstrap?.env) continue;
              for (const [k, v] of Object.entries(spec.bootstrap.env)) {
                if (!(k in sentinelEnv)) sentinelEnv[k] = v;
              }
            }
            if (Object.keys(sentinelEnv).length > 0) {
              const envWithFiles = await attachCapBootstrapFiles(sentinelEnv, sandbox);
              await sandbox.setEnvVars(envWithFiles);
            }
          } catch (err) {
            console.error(
              `[session-do] cap sentinel env injection failed (continuing without): ${(err as Error).message}`,
            );
          }
        }
      },
    });
  } catch (err) {
    port.currentWarmupGen = null;
    port.hasWritableManagedMemoryMount = false;
    port.mountedMemoryFacts = [];
    port.mountedSessionResources = [];
    console.error(
      `[warmup] failed session=${port.state.session_id ?? "unknown"}: ${err instanceof Error ? err.message : String(err)}`,
    );
    const fenceLost =
      err instanceof SessionSandboxFenceLostError
      || err instanceof SessionExecutionLostError
      || (err instanceof Error && err.name === "ExecutionFenceLostError");
    if (!fenceLost) {
      port.broadcastEvent(createSandboxWarmupFailureEvent(err));
    }
    throw err;
  }
}

/**
 * Commit writable canonical Memory mounts before the public idle boundary,
 * fenced by the active durable execution fence.
 */
export async function synchronizeSessionDoManagedMemoryStores(
  port: SessionDoSandboxPort,
  executionFence: SessionExecutionFence | undefined,
): Promise<void> {
  const binding = port.env.MAIN_MCP;
  const tenantId = port.state.tenant_id;
  const sessionId = port.state.session_id;
  const runtimeGeneration = port.currentWarmupGen;
  if (
    !port.hasWritableManagedMemoryMount
    || binding === undefined
    || executionFence === undefined
    || tenantId.length === 0
    || sessionId.length === 0
    || runtimeGeneration === null
  ) return;
  if (port.portsSandbox === null) throw new Error("Managed Memory has no sandbox to synchronize");
  await port.portsSandbox.syncStorage("checkpoint");
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await binding.synchronizeManagedMemorySnapshots({
        tenantId,
        sessionId,
        runtimeGeneration,
        executionFence,
      });
      if (result.type === "fence_lost") {
        const error = new Error("Managed Memory synchronization lost its execution fence");
        error.name = "ExecutionFenceLostError";
        throw error;
      }
      if (result.type === "not_found") {
        throw new Error(`Managed Session ${sessionId} was not found during Memory synchronization`);
      }
      if (result.conflicts.length > 0 || result.recoveredWipes.length > 0) {
        logWarn(
          {
            op: "session_do.memory_sync.rebased",
            session_id: sessionId,
            conflicts: result.conflicts,
            recovered_wipes: result.recoveredWipes,
          },
          "canonical Memory won one or more workspace reconciliation conflicts",
        );
      }
      return;
    } catch (error) {
      if (error instanceof Error && error.name === "ExecutionFenceLostError") {
        throw error;
      }
      lastError = error;
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Managed Memory synchronization failed: ${String(lastError)}`);
}
