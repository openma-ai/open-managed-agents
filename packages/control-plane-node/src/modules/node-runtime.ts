import { describeWorkDispatchError } from "../lib/work-dispatch-error.js";
import { createNodeWorkFinalizationHost } from "../lib/work-finalization-host/index.js";
import { createNodeWorkArtifactPublisher } from "../openai-artifact-publication.js";
import { SessionRuntimeHistoryApplicationService } from "@open-managed-agents/managed-agents-application";
/**
 * Combine the foundation and official Managed Sessions stages, then assemble
 * the legacy route-service bundle and API-key storage. HTTP mounting and
 * lifecycle ownership belong to node-http.ts and node-assembly.ts.
 */
import { createNodeEnvironmentWorkWorker } from "../lib/node-environment-work-worker.js";
import { managedAgentsPortTokens } from "@open-managed-agents/app/managed-agents";
import { createManagedNodeRuntime } from "./node-managed.js";
import { createNodeFoundation } from "./node-foundation.js";

import { type Logger } from "@open-managed-agents/observability";

import type { SessionEvent } from "@open-managed-agents/shared";

import { type RouteServices, type ApiKeyStorage, type ApiKeyMeta, type ApiKeyRecord } from "@open-managed-agents/http-routes";

import { SqlKvStore } from "@open-managed-agents/kv-store/adapters/sql";

import { Disposables } from "../lifecycle.js";
import type { NodeComponents } from "../components.js";

export async function createNodeRuntime(
  components: NodeComponents,
  disposables: Disposables,
  log: { current: Logger | null },
) {
  const foundation = await createNodeFoundation(components, disposables, log);
  const {
    config,
    processMode,
    ownsLongLivedProcesses,
    logger,
    metrics,
    tracer,
    sql,
    dialect,
    drizzleDb,
    backendDescription,
    platformRootSecret,
    secrets,
    openAIAgentsSecrets,
    authDisabled,
    auth,
    agentStore,
    vaultService,
    credentialService,
    sessionsService,
    filesService,
    evalsService,
    environmentsService,
    modelCardsService,
    memoryBlobDescription,
    memoryService,
    dreamsService,
    outputsRoot,
    sessionOutputs,
    filesBlob,
    filesBlobDescription,
    newEventLog,
    hub,
    realtimeDescription,
    sessionRegistry,
  } = foundation;
  const { sharedSessionOutputs } = foundation;

  const managed = await createManagedNodeRuntime(foundation, components, disposables);
  const {
    mcpProxyPorts,
    inferenceProxyPorts,
    managedAcpCapabilities,
    managedRuntimeRunner,
    managedRuntimeReaders,
    managedSessionExecutionWorker,
    managedToolWorker,
    managedSessionExecutionCoordinator,
    managedSessionRealtime,
    managedSessionRuntimeStream,
    nodeSessionLifecycleHooks,
    managedSessionsComposition,
    managedEnvironmentWorkSessionTokenCrypto,
    managedEnvironmentWorkStore,
    sessionSandboxes,
    managedDeploymentsRoutes,
    managedDeploymentRunsRoutes,
    managedEnvironmentsRoutes,
    managedEnvironmentWorkRoutes,
    managedEnvironmentWebhook,
    managedDreamsRoutes,
    managedModelsRoutes,
    managedTunnelsRoutes,
    managedTunnelCertificateRoutes,
    managedFilesRoutes,
    managedMemoryStoresRoutes,
    managedMemoriesRoutes,
    managedMemoryVersionsRoutes,
    managedSkillsRoutes,
    managedSkillVersionsRoutes,
    managedPlatform,
    managedVaultsRoutes,
    managedCredentialsRoutes,
    managedCapCliDeviceFlowRoutes,
    managedMcpOAuthRoutes,
    managedMcpOAuthCliRoutes,
    managedMcpOAuthCliCallback,
    managedCredentialEgressRoutes,
    managedUserProfilesRoutes,
  } = managed;

  const workFinalizationHost = await createNodeWorkFinalizationHost({
    sql, dialect, blobs: filesBlob, sandboxes: sessionSandboxes,
    afterExecution: createNodeWorkArtifactPublisher({
      historyForWorkspace: workspaceId => new SessionRuntimeHistoryApplicationService({ workspaceId, source: managedRuntimeReaders.history }),
      filesForWorkspace: workspaceId => managedPlatform.app({ workspaceId }).port(managedAgentsPortTokens.files),
      secrets: openAIAgentsSecrets, environmentId: session => `oai_env_${session.id}`, logger,
    }),
    observe: event => logger.info({ op: "main-node.environment_work.operation", ...event }, "Work operation"),
  });

  const managedEnvironmentWorkWorker = createNodeEnvironmentWorkWorker({
    tracer,
    sql, config, work: managedEnvironmentWorkStore, sandboxes: sessionSandboxes, capabilities: managedAcpCapabilities,
    application: workspaceId => managedPlatform.app({ workspaceId }).port(managedAgentsPortTokens.environmentWork),
    recovery: managedSessionsComposition,
    wakeup: managedEnvironmentWebhook,
    observe: event => logger.info({ op: "main-node.environment_work.operation", ...event }, "Work operation"),
    onError: error => logger.error({ op: "main-node.environment_work.dispatch_failed",
      error: describeWorkDispatchError(error, Object.entries(process.env)
        .filter(([key]) => /secret|token|password|key|credential/i.test(key))
        .flatMap(([, value]) => value === undefined ? [] : [value])),
    }, "Work dispatch failed; durable poll will retry"),
  });

  // ─── Services bundle ────────────────────────────────────────────────────

  const kv = new SqlKvStore({ db: drizzleDb, tenantId: "default" });

  const services: RouteServices = {
    sql,
    agents: agentStore,
    vaults: vaultService,
    credentials: credentialService,
    memory: memoryService,
    sessions: sessionsService,
    dreams: dreamsService,
    kv,
    newEventLog,
    hub: {
      publish: (sid, ev) => hub.publish(sid, ev as SessionEvent),
      attach: (sid, writer) => hub.attach(sid, writer),
    },
    sessionRegistry: {
      // Dead wiring: nothing in http-routes (or elsewhere) calls
      // sessionRegistry.enqueueUserMessage. Live legacy /v1/oma traffic goes
      // through NodeSessionRouter.appendEvent (queue + takeSteeringInputs);
      // managed sessions go through SessionEventsApplication → execution
      // worker. Left as a no-queue fallback only if a forgotten caller exists.
      enqueueUserMessage: (sid, tenantId, agentId, ev) => {
        void sessionRegistry
          .getOrCreate(sid, tenantId)
          .then((entry) =>
            entry.machine.runHarnessTurn(agentId, ev as import("@open-managed-agents/shared").UserMessageEvent),
          )
          .catch((err) => {
            logger.error(
              { err, op: "session.harness_turn.failed", session_id: sid, agent_id: agentId },
              "harness turn failed",
            );
            void newEventLog(sid).appendAsync({
              type: "session.error",
              error: "harness_turn_failed",
              message: err instanceof Error ? err.message : String(err),
            } as unknown as SessionEvent);
          });
      },
      interrupt: (sid) => {
        sessionRegistry.interrupt?.(sid);
      },
    },
    background: {
      run: (p) => {
        void p.catch((err) =>
          logger.error({ err, op: "main-node.background.failed" }, "background task failed"),
        );
      },
    },
    outputsRoot,
    logger,
    metrics,
    tracer,
  };

  // ─── API key storage (SQL) ──────────────────────────────────────────────

  const apiKeyStorage: ApiKeyStorage = {
    async insert({ id, hash, prefix, record }) {
      await sql
        .prepare(
          `INSERT INTO api_keys (
             id, tenant_id, user_id, name, prefix, hash,
             credential_type, environment_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          record.tenant_id,
          record.user_id ?? null,
          record.name,
          prefix,
          hash,
          record.credential?.type ?? "workspace",
          record.credential?.type === "environment"
            ? record.credential.environmentId
            : null,
          Date.parse(record.created_at),
        )
        .run();
    },
    async listByTenant(tenantId) {
      const r = await sql
        .prepare(
          `SELECT id, name, prefix, credential_type, environment_id, created_at FROM api_keys
            WHERE tenant_id = ? AND revoked_at IS NULL
            ORDER BY created_at DESC`,
        )
        .bind(tenantId)
        .all<{
          id: string;
          name: string;
          prefix: string;
          credential_type: string;
          environment_id: string | null;
          created_at: number;
        }>();
      return (r.results ?? []).map<ApiKeyMeta>((row) => ({
        id: row.id,
        name: row.name,
        prefix: row.prefix,
        created_at: msToIso(row.created_at),
        credential: row.credential_type === "environment" && row.environment_id !== null
          ? { type: "environment", environmentId: row.environment_id }
          : { type: "workspace" },
      }));
    },
    async findByHash(hash) {
      const row = await sql
        .prepare(
          `SELECT id, tenant_id, user_id, name, credential_type, environment_id, created_at FROM api_keys
            WHERE hash = ? AND revoked_at IS NULL`,
        )
        .bind(hash)
        .first<{
          id: string;
          tenant_id: string;
          user_id: string | null;
          name: string;
          credential_type: string;
          environment_id: string | null;
          created_at: number;
        }>();
      if (!row) return null;
      const rec: ApiKeyRecord = {
        id: row.id,
        tenant_id: row.tenant_id,
        ...(row.user_id ? { user_id: row.user_id } : {}),
        name: row.name,
        created_at: msToIso(row.created_at),
        credential: row.credential_type === "environment" && row.environment_id !== null
          ? { type: "environment", environmentId: row.environment_id }
          : { type: "workspace" },
      };
      return rec;
    },
    async deleteById(tenantId, id) {
      const r = await sql
        .prepare(
          `UPDATE api_keys SET revoked_at = ? WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL`,
        )
        .bind(Date.now(), tenantId, id)
        .run();
      return (r.meta?.changes ?? 0) > 0;
    },
  };

  return {
    workFinalizationHost,
    sessionSandboxes,
    config,
    processMode,
    ownsLongLivedProcesses,
    logger,
    metrics,
    tracer,
    sql,
    dialect,
    drizzleDb,
    backendDescription,
    platformRootSecret,
    secrets,
    openAIAgentsSecrets,
    authDisabled,
    auth,
    agentStore,
    vaultService,
    credentialService,
    sessionsService,
    filesService,
    evalsService,
    environmentsService,
    modelCardsService,
    memoryBlobDescription,
    memoryService,
    outputsRoot,
    sessionOutputs,
    sharedSessionOutputs,
    filesBlob,
    filesBlobDescription,
    newEventLog,
    hub,
    realtimeDescription,
    sessionRegistry,
    resolveDreamModelCredentials: foundation.resolveDreamModelCredentials,
    mcpProxyPorts,
    inferenceProxyPorts,
    managedAcpCapabilities,
    managedRuntimeRunner,
    managedRuntimeReaders,
    managedSessionExecutionWorker,
    managedToolWorker,
    managedSessionExecutionCoordinator,
    managedSessionRealtime,
    managedSessionRuntimeStream,
    nodeSessionLifecycleHooks,
    managedSessionsComposition,
    managedEnvironmentWorkSessionTokenCrypto,
    managedEnvironmentWorkStore,
    managedEnvironmentWorkWorker,
    managedDeploymentsRoutes,
    managedDeploymentRunsRoutes,
    managedEnvironmentsRoutes,
    managedEnvironmentWorkRoutes,
    managedEnvironmentWebhook,
    managedDreamsRoutes,
    managedModelsRoutes,
    managedTunnelsRoutes,
    managedTunnelCertificateRoutes,
    managedFilesRoutes,
    managedMemoryStoresRoutes,
    managedMemoriesRoutes,
    managedMemoryVersionsRoutes,
    managedSkillsRoutes,
    managedSkillVersionsRoutes,
    managedPlatform,
    managedVaultsRoutes,
    managedCredentialsRoutes,
    managedCapCliDeviceFlowRoutes,
    managedMcpOAuthRoutes,
    managedMcpOAuthCliRoutes,
    managedMcpOAuthCliCallback,
    managedCredentialEgressRoutes,
    managedUserProfilesRoutes,
    kv,
    services,
    apiKeyStorage,
  };
}

function msToIso(ms: number | string): string {
  const value = Number(ms);
  if (!Number.isFinite(value)) throw new Error(`Invalid API key timestamp: ${String(ms)}`);
  return new Date(value).toISOString();
}

export type NodeRuntime = Awaited<ReturnType<typeof createNodeRuntime>>;
