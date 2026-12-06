import { nodeCoreCustomToolsHttp } from "../lib/node-core-custom-tools-http.js";
import { nodeToolRequestsHttp } from "../lib/node-tool-requests-http.js";
import { nodeWorkBootstrapRoutes } from "./node-work-bootstrap.js";
import { SqlWorkFinalization } from "@open-managed-agents/managed-agents-adapters-sql";
import { WorkFinalizationApplication, type WorkFinalizationHostPort } from "@open-managed-agents/managed-agents-application";
import { buildWorkFinalizationRoutes } from "@open-managed-agents/http-routes";
import { authenticateWorkFinalizationBearer } from "@open-managed-agents/managed-agents-adapters-runtime";

/**
 * apps/main-node — Node control-plane assembly for the Open Managed Agents API.
 *
 * createNodeControlPlane(components) is the composition root: it receives the
 * components a deployment chose (see components.ts — database, secrets, auth,
 * email, sandbox, realtime, blobs, store overrides — and the plain NodeConfig
 * from config.ts), builds the stores, Session runtimes and background
 * workers on top of them, mounts the route bundles from
 * @open-managed-agents/http-routes and the Managed Agents API, and returns a
 * handle that owns all of it. Route bodies live in packages/http-routes;
 * storage adapters in their respective packages.
 *
 * nodeDefaults(config) builds the components from configuration alone;
 * index.ts is the executable entrypoint (process.env, listen, signals).
 */

import { SqlWorkModelEgress, SqlSessionSource } from "@open-managed-agents/managed-agents-adapters-sql";
import { authenticateSandboxToken } from "@open-managed-agents/sandbox-gateway";
import { extractHostedInferenceProxyToken } from "@open-managed-agents/inference-proxy";
import { SqlSessionRuntimeProjectionPersistence } from "@open-managed-agents/managed-agents-adapters-sql";
import { buildWorkInputRoutes, buildWorkStartupFailureRoutes } from "@open-managed-agents/http-routes";
import { authenticateWorkInputBearer, authenticateEnvironmentWorkSessionBearer } from "@open-managed-agents/managed-agents-adapters-runtime";
import { nodeExecutionChannelsHttp } from "../lib/node-execution-channels-http.js";
import { serveStatic } from "@hono/node-server/serve-static";
import { buildMatterProxyRoutes, buildMatterWebhookRoutes, matterTrustedAuth } from "../lib/matter-proxy.js";
import { Hono } from "hono";
import { mountKimiKhaCompat } from "../kimi-kha/index.js";
import { getHarnessCatalog } from "@open-managed-agents/agent-harness";
import { OpenAIAgentsProtocolError } from "@open-managed-agents/openai-agents-api";
import { createArtifactsHandler, createManagedSessionMapping, createResourcesHandler, createSessionsHandler } from "@open-managed-agents/openai-agents-compat";

import { buildNodeOpenAIAgentsRoutes } from "../openai-agents.js";
import { createNodeOpenAIAgentsRuntime } from "../openai-managed-runtime.js";

import { requestMetrics, tracerMiddleware } from "@open-managed-agents/observability";

import {
  toFileRecord,
  decodeOutputId,
  isSafeOutputFilename,
  unifiedPageErrorMessage,
  unifiedPageHttpBody,
} from "@open-managed-agents/files-store";

import { listAuthProviders } from "@open-managed-agents/shared";

import { buildAgentRoutes as buildLegacyAgentRoutes, buildVaultRoutes as buildLegacyVaultRoutes, buildModelCardRoutes, buildEnvironmentRoutes as buildLegacyEnvironmentRoutes, buildSessionRoutes, buildMemoryRoutes as buildLegacyMemoryRoutes, buildDreamRoutes, buildTenantRoutes, buildMeRoutes, buildApiKeyRoutes, buildEvalRoutes, buildIntegrationsRoutes, buildIntegrationsGatewayRoutes, buildSandboxImageRoutes, buildHarnessCatalogRoutes, type InstallProxyForwarder, mintApiKeyOnStorage, sha256Hex } from "@open-managed-agents/http-routes";
import { buildAgentRoutes as buildManagedAgentRoutes, buildManagedSessionsApi } from "@open-managed-agents/managed-agents-api";
import { EMPTY_SANDBOX_IMAGE_CATALOG, isNoEnvironmentSandbox } from "@open-managed-agents/sandbox";
import { SessionRuntimeHistoryApplicationService, SessionRuntimeProjectionApplicationService } from "@open-managed-agents/managed-agents-application";

import { managedAgentsPortTokens } from "@open-managed-agents/app/managed-agents";

import { ingestEnvironmentWorkRuntimeEvents, sealedSandboxBearerCodec } from "@open-managed-agents/managed-agents-adapters-runtime";
import { authenticateSandboxBearer } from "@open-managed-agents/sandbox-gateway";
import { isCurrentEnvironmentWorkClaim } from "@open-managed-agents/environment-work-store";

import { buildOmaModelsHttpRoutes } from "@open-managed-agents/managed-agents-adapters-http";
import { buildNodeRepos, SqlFeishuInstallationRepo, SqlFeishuPublicationRepo, SqlSlackInstallationRepo, SqlSlackPublicationRepo, SqlSlackAppRepo, CryptoIdGenerator, WorkerHttpClient, type NodeReposEnv } from "@open-managed-agents/integrations-adapters-node";
import { NodeInstallBridge, buildNodeProvidersForRequest } from "../lib/node-install-bridge.js";
import { OmaVaultResolver } from "@open-managed-agents/oma-cap-adapter";
import { NodeSessionRouter } from "../lib/node-session-router.js";
import { SqlSessionExecutionStore } from "@open-managed-agents/session-runtime-sql";
import { configureFeishuAgentTools, sqlSessionMetadataReader } from "../lib/feishu-agent-tools.js";
import { nodeOutputsAdapter } from "../lib/node-outputs-adapter.js";
import { createFsSessionOutputSource } from "../lib/fs-session-output-source.js";

import { createAuthMiddleware as buildAuthMw, type ApiKeyResolution } from "@open-managed-agents/auth";
import { ensureTenantSqlite } from "../tenants.js";

import { join, relative } from "node:path";
import { readFileSync } from "node:fs";
import {
  BRANDING_PATH,
  brandIndexHtml,
  loadConsoleBranding,
  safeBrandingFile,
  staticRoot,
} from "../lib/console-branding.js";

import { buildNodeSkillsRoutes } from "../lib/node-skills-routes.js";
import { nodeEvalDeps } from "../lib/node-eval-runtime.js";
import { execManagedSandbox, ManagedSandboxExecError } from "../lib/managed-sandbox-exec.js";
import { buildSkillSourcesRoutes, createSourceFetcher } from "../lib/skill-sources.js";
import { SqlKvStore } from "@open-managed-agents/kv-store/adapters/sql";

import { createInferenceProxyRoutes, createMcpProxyRoutes } from "@open-managed-agents/http-routes/proxy";

import { Disposables } from "../lifecycle.js";

import type { NodeRuntime } from "./node-runtime.js";
import type { NodeControlPlaneApp } from "./node-assembly.js";

export async function mountNodeHttp(runtime: NodeRuntime, disposables: Disposables, workFinalizationHost?: WorkFinalizationHostPort): Promise<NodeControlPlaneApp> {
  const {
    config,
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
    filesBlob,
    filesBlobDescription,
    newEventLog,
    hub,
    realtimeDescription,
    sessionRegistry,
    resolveDreamModelCredentials,
    mcpProxyPorts,
    inferenceProxyPorts,
    managedAcpCapabilities,
    managedRuntimeRunner,
    managedRuntimeReaders,
    managedSessionRuntimeStream,
    managedSessionExecutionCoordinator,
    managedSessionRealtime,
    nodeSessionLifecycleHooks,
    managedSessionsComposition,
    managedEnvironmentWorkSessionTokenCrypto,
    managedEnvironmentWorkStore,
    managedDeploymentsRoutes,
    managedDeploymentRunsRoutes,
    managedEnvironmentsRoutes,
    managedEnvironmentWorkRoutes,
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
    services,
    apiKeyStorage,
  } = runtime;
  let feishuRunner: { stop: () => Promise<void> } | null = null;
  // ─── HTTP ───────────────────────────────────────────────────────────────

  const app = new Hono<{
    Variables: {
      tenant_id: string;
      user_id?: string;
      auth_credential?: ApiKeyResolution["credential"];
    };
  }>();

  // Observability middleware first so it captures auth failures, rate-limit
  // rejects, and unhandled exceptions. Mirrors apps/main's CF wiring.
  app.use("*", requestMetrics({ recorder: metrics }));
  app.use("*", tracerMiddleware({ tracer }));

  // Prometheus scrape endpoint. When METRICS_BIND_TOKEN is set, callers must
  // pass it in `x-metrics-token`; absent, the endpoint is open on the same
  // port (acceptable for self-host single-operator deploys, documented in
  // .env.example). For prod, ops should either set the token or front the
  // app with a reverse proxy that filters /metrics.
  const metricsToken = config.http.metricsToken;
  app.get("/metrics", async (c) => {
    if (metricsToken && c.req.header("x-metrics-token") !== metricsToken) {
      return c.text("forbidden", 403);
    }
    const text = await metrics.getPromText();
    return new Response(text, {
      headers: { "Content-Type": metrics.promContentType() },
    });
  });

  app.get("/health", (c) =>
    c.json({
      status: "ok",
      runtime: "node",
      pid: process.pid,
      uptime_s: Math.round(process.uptime()),
      auth: auth === null ? "disabled" : auth.description,
      backends: {
        agents: dialect,
        events: dialect,
        hub: realtimeDescription,
        memory_blobs: memoryBlobDescription,
        files_blobs: filesBlobDescription,
        v1_stream: managedSessionRuntimeStream === null ? "in-memory" : "sql-replicated",
        db: backendDescription,
      },
    }),
  );

  const signInMethods = auth?.signInMethods;
  app.get("/auth-info", (c) =>
    c.json({
      providers: authDisabled
        ? []
        : listAuthProviders({
            emailOtp: config.auth.requireEmailVerify,
            emailPassword: signInMethods?.emailPassword ?? true,
            googleClientId: config.auth.google.clientId,
            googleClientSecret: config.auth.google.clientSecret,
            githubClientId: config.auth.github.clientId,
            githubClientSecret: config.auth.github.clientSecret,
          }),
      // Deployment-configured OpenID Connect providers: [{ id, name }].
      oidc: authDisabled ? [] : signInMethods?.oidc ?? [],
      email_password: !authDisabled && (signInMethods?.emailPassword ?? true),
      turnstile_site_key: null,
    }),
  );

  if (auth) {
    app.on(["GET", "POST"], "/auth/*", (c) => auth.handler(c.req.raw));
  }

  // Auth middleware via packages/auth — same five-priority resolution as
  // apps/main on CF.
  const authMw = buildAuthMw({
    disabled: authDisabled,
    bypassPath: (path) => path === "/health" || path.startsWith("/auth/"),
    resolveSession: (headers) => auth ? auth.resolveSession(headers) : Promise.resolve(null),
    resolveApiKey: async (apiKey) => {
      if (config.http.apiKey && apiKey === config.http.apiKey) {
        return { tenantId: "default" };
      }
      const hash = await sha256Hex(apiKey);
      const rec = await apiKeyStorage.findByHash(hash);
      if (!rec) return null;
      return {
        tenantId: rec.tenant_id,
        userId: rec.user_id,
        credential: rec.credential,
      };
    },
    // The sandbox token (#561): one execution-row read, scope + route checked.
    resolveSandboxToken: (request) => managedAcpCapabilities.authenticateToken(request),
    resolveBearerToken: async ({ token, method, path }) => {
      if (managedEnvironmentWorkSessionTokenCrypto === null) return null;
      // The shared sealed bearer check (design §0.0 rule 10, §0.0b B.4): the Work token only.
      const decision = await authenticateSandboxBearer({ work: {
        codec: sealedSandboxBearerCodec(managedEnvironmentWorkSessionTokenCrypto, () => new Date()),
        isCurrentClaim: (claim) => isCurrentEnvironmentWorkClaim({
          store: managedEnvironmentWorkStore,
          now: () => new Date(),
        }, claim),
      } }, { token, method, path });
      // A database error is not a rejection: the middleware answers 503.
      if (decision.type === "unavailable") throw decision.error instanceof Error ? decision.error : new Error("sealed bearer could not be checked");
      if (decision.type === "none") return null;
      const scoped = decision.resolution;
      return {
            tenantId: scoped.workspaceId,
            credential: {
              type: "environment_work_session",
              environmentId: scoped.environmentId,
              sessionId: scoped.sessionId,
              workId: scoped.workId,
              claimedAt: scoped.claimedAt,
              generation: scoped.generation,
            },
          };
    },
    defaultTenantForUser: async (userId) => {
      const row = await sql
        .prepare(
          `SELECT tenant_id FROM membership WHERE user_id = ? ORDER BY created_at ASC, tenant_id ASC LIMIT 1`,
        )
        .bind(userId)
        .first<{ tenant_id: string }>();
      return row?.tenant_id ?? null;
    },
    hasMembership: async (userId, tenantId) => {
      const row = await sql
        .prepare(
          `SELECT 1 AS one FROM membership WHERE user_id = ? AND tenant_id = ? LIMIT 1`,
        )
        .bind(userId, tenantId)
        .first<{ one: number }>();
      return row !== null;
    },
    ensureTenantForUser: (s) => ensureTenantSqlite(sql, s.userId, s.name, s.email),
  });

  app.route("/v1/oma/egress", managedCredentialEgressRoutes);
  app.use("/v1/oma/oauth/callback", managedMcpOAuthCliCallback);

  app.route("/v1/oma/sessions", nodeWorkBootstrapRoutes(runtime));

  app.route("/v1/oma/sessions", buildWorkFinalizationRoutes({
    authenticate: async (token, method, path) => managedEnvironmentWorkSessionTokenCrypto === null ? null
      : authenticateWorkFinalizationBearer({ token, method, path, crypto: managedEnvironmentWorkSessionTokenCrypto,
          now: () => new Date(), find: claim => managedEnvironmentWorkStore.find(claim) }),
    applicationFor: async () => new WorkFinalizationApplication({
      persistence: new SqlWorkFinalization(sql, { dialect }), host: workFinalizationHost,
    }),
  }));

  app.route("/v1/oma/sessions", buildWorkInputRoutes({
    authenticate: async (token, method, path) => managedEnvironmentWorkSessionTokenCrypto === null ? null
      : authenticateWorkInputBearer({ token, method, path, crypto: managedEnvironmentWorkSessionTokenCrypto,
          now: () => new Date(), find: claim => managedEnvironmentWorkStore.find(claim) }),
    applicationFor: async () => managedSessionsComposition.workInputs(),
  }));

  app.route("/v1/oma/sessions", buildWorkStartupFailureRoutes({
    authenticate: async (token, path) => {
      if (managedEnvironmentWorkSessionTokenCrypto === null) return null;
      return authenticateEnvironmentWorkSessionBearer({ token, path, method: "POST",
        crypto: managedEnvironmentWorkSessionTokenCrypto, now: () => new Date(),
        isCurrent: async claim => {
          const work = await managedEnvironmentWorkStore.find(claim);
          return work !== null && work.secret.sessionsToken === token &&
            work.work.data.type === "session" && work.work.data.id === claim.sessionId;
        },
      });
    },
    persistenceFor: async () => new SqlSessionRuntimeProjectionPersistence(sql, { dialect }),
  }));
  app.route("/v1/oma/sessions", nodeCoreCustomToolsHttp(sql, dialect));
  app.route("/v1/oma/sessions", nodeExecutionChannelsHttp({ tokens: managedAcpCapabilities.tokens, sql, modelCards: modelCardsService, gatewayBaseUrl: config.http.gatewayOrigin }));
  app.route("/v1/oma/sessions", nodeToolRequestsHttp(runtime));

  const v1 = new Hono<{
    Variables: {
      tenant_id: string;
      user_id?: string;
      auth_credential?: ApiKeyResolution["credential"];
    };
  }>();
  // The Matter service acts in a workspace with the shared proxy secret.
  v1.use("*", config.http.matter ? matterTrustedAuth(config.http.matter.proxySecret, authMw) : authMw);

  v1.post("/oma/sessions/:sessionId/runtime-events", async (c) => {
    const credential = c.get("auth_credential");
    if (credential?.type !== "environment_work_session") {
      return c.json({ error: "Environment Work session credential required" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Request body must be valid JSON" }, 400);
    }
    const result = await ingestEnvironmentWorkRuntimeEvents({
      dialect: dialect === "postgres" || dialect === "mysql" ? dialect : "sqlite",
      claim: {
        workspaceId: c.get("tenant_id"),
        environmentId: credential.environmentId,
        sessionId: credential.sessionId,
        workId: credential.workId,
        generation: credential.generation,
      },
      sessionId: c.req.param("sessionId"),
      body,
      projection: new SessionRuntimeProjectionApplicationService({
        workspaceId: c.get("tenant_id"),
        persistence: managedSessionsComposition.runtimeProjection,
      }),
      publish: async () => {},
    });
    if (result.type === "recorded") {
      return c.json({ data: result.eventIds.map((id) => ({ id })) }, 200);
    }
    if (result.type === "invalid_request") {
      return c.json({ error: result.message }, 400);
    }
    if (result.type === "not_found") return c.json({ error: "Session not found" }, 404);
    if (result.type === "forbidden") return c.json({ error: "Forbidden" }, 403);
    return c.json({ error: result.type }, 409);
  });

  // Mount route bundles. Same paths CF uses; behavior preserved. Once a tenant
  // has configured model cards, agent model handles must resolve to an active
  // card. A tenant with no cards may still save agents (so onboarding can add
  // the card afterwards), but every model call fails until a card exists:
  // there is no platform key fallback.
  v1.route("/agents", buildManagedAgentRoutes((context) =>
    managedPlatform
      .app({
        workspaceId: (context.var as { tenant_id: string }).tenant_id,
      })
      .port(managedAgentsPortTokens.agents),
  ));
  v1.route("/oma/agents", buildLegacyAgentRoutes({
    application: (context) => managedPlatform.app({
      workspaceId: (context.var as { tenant_id: string }).tenant_id,
    }).port(managedAgentsPortTokens.agents),
    services,
    hasActiveSessionsByAgent: async (tenantId, agentId) =>
      await sessionsService.hasActiveByAgent({ tenantId, agentId }) ||
      (await sql.prepare("SELECT id FROM managed_sessions WHERE workspace_id = ? AND agent_id = ? AND archived_at IS NULL LIMIT 1").bind(tenantId, agentId).first()) !== null,
    hasActiveEvalsByAgent: (tenantId, agentId) => evalsService.hasActiveByAgent({ tenantId, agentId }),
    validateModel: async (tenantId, model) => {
      const cards = await modelCardsService.list({ tenantId });
      const active = cards.filter((card) => card.archived_at === null);
      if (active.length === 0) return { valid: true };
      const modelId = typeof model === "string" ? model : model.id;
      if (!active.some((card) => card.model_id === modelId)) {
        return {
          valid: false,
          error: `No model card with model_id "${modelId}". Create a card with that handle, or set agent.model to an existing card's model_id.`,
        };
      }
      return { valid: true };
    },
  }));
  const sessionRouter = new NodeSessionRouter({
    sql,
    hub,
    registry: sessionRegistry,
    newEventLog,
  });
  v1.route("/sessions", buildManagedSessionsApi({
    sessions: (context) =>
      managedSessionsComposition.portsFor(
        (context.var as { tenant_id: string }).tenant_id,
      ).sessions,
    sessionEvents: (context) => {
      const port = managedSessionsComposition.portsFor(
        (context.var as { tenant_id: string }).tenant_id,
      ).sessionEvents;
      // In-process binding only: callers cannot set this through HTTP headers.
      if (context.env?.khaRequireRunningInterrupt !== true) return port;
      return {
        sendSessionEvents: (command) => port.sendSessionEvents({ ...command, requireRunningInterrupt: true }),
        listSessionEvents: port.listSessionEvents.bind(port),
        streamSessionEvents: port.streamSessionEvents.bind(port),
      };
    },
    sessionResources: (context) =>
      managedSessionsComposition.portsFor(
        (context.var as { tenant_id: string }).tenant_id,
      ).sessionResources,
    sessionThreads: (context) =>
      managedSessionsComposition.portsFor(
        (context.var as { tenant_id: string }).tenant_id,
      ).sessionThreads,
    sessionThreadEvents: (context) =>
      managedSessionsComposition.portsFor(
        (context.var as { tenant_id: string }).tenant_id,
      ).sessionThreadEvents,
  }, {
    outputs: {
      workspaceId: (context) =>
        (context.var as { tenant_id: string }).tenant_id,
      store: sessionOutputs,
    },
  }));
  // Console cancel queued (same path as CF managedSessionQueueRoutes).
  // Managed sessions: shared SQL execution outbox + realtime lifecycle frames.
  // Legacy harness sessions fall through to buildSessionRoutes → NodeSessionRouter.
  const managedQueueStore = managedSessionExecutionCoordinator
    ?? new SqlSessionExecutionStore(sql);
  v1.delete("/oma/sessions/:sessionId/pending/:eventId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const eventId = c.req.param("eventId");
    const workspaceId = c.var.tenant_id;
    const managed = await sql
      .prepare("SELECT id FROM managed_sessions WHERE workspace_id = ? AND id = ? LIMIT 1")
      .bind(workspaceId, sessionId)
      .first();
    if (!managed) {
      // Legacy /v1/oma session — SessionRouter owns the outbox.
      const result = await sessionRouter.cancelPending(sessionId, eventId);
      return new Response(result.body, {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    }
    const cancelledAtMs = Date.now();
    const cancelledAt = new Date(cancelledAtMs).toISOString();
    const result = await managedQueueStore.cancelQueued({
      workspaceId,
      sessionId,
      executionId: eventId,
      cancelledAt,
    });
    if (result.type !== "cancelled") {
      return c.json({
        cancelled: false,
        reason: result.reason,
        id: eventId,
        ...(result.execution?.attempt?.claimedAt
          ? { processed_at: result.execution.attempt.claimedAt }
          : result.execution?.settledAt
            ? { processed_at: result.execution.settledAt }
            : {}),
      }, 409);
    }
    managedSessionRealtime?.publish({
      workspaceId,
      sessionId,
      frame: {
        event: {
          type: "system.user_message_cancelled",
          event_id: eventId,
          pending_seq: 0,
          session_thread_id: result.execution.laneId ?? "sthr_primary",
          cancelled_at: cancelledAtMs,
        } as never,
      },
    });
    return c.json({ cancelled: true, id: eventId, cancelled_at: cancelledAt }, 200);
  });

  // Managed Session sandbox exec: runs a command in the sandbox the Session
  // is bound to, from the control plane, while the Session is not running.
  // Used by evaluation to grade in the same sandbox after the agent's turn.
  // Legacy `/:id/exec` below stays on the retiring NodeSessionRouter.
  v1.post("/oma/sessions/:sessionId/sandbox/exec", async (c) => {
    const workspaceId = c.var.tenant_id;
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json<{ command?: unknown; timeout_ms?: unknown }>().catch(() => null);
    if (body === null || typeof body.command !== "string" || body.command.length === 0) {
      return c.json({ error: "command is required" }, 400);
    }
    const timeoutMs = body.timeout_ms === undefined ? 60_000 : body.timeout_ms;
    if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3_600_000) {
      return c.json({ error: "timeout_ms must be an integer between 1 and 3600000" }, 400);
    }
    const found = await managedSessionsComposition.portsFor(workspaceId).sessions.retrieveSession({ sessionId });
    if (found.type !== "found" || found.session.archivedAt !== null) return c.json({ error: "Session not found" }, 404);
    if (found.session.status === "running" || found.session.status === "rescheduling") {
      return c.json({ error: `Session is ${found.session.status}; exec requires a session that is not running` }, 409);
    }
    const sandbox = managedRuntimeRunner.connectedSandbox({ workspaceId, sessionId });
    if (sandbox === null || isNoEnvironmentSandbox(sandbox)) {
      return c.json({ error: "Session has no connected sandbox" }, 409);
    }
    try {
      return c.json(await execManagedSandbox(sandbox, body.command, timeoutMs));
    } catch (error) {
      return c.json({
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof ManagedSandboxExecError && error.output !== undefined ? { output: error.output } : {}),
      }, 502);
    }
  });

  v1.route("/oma/sessions", buildSessionRoutes({
    services,
    router: sessionRouter,
    outputs: nodeOutputsAdapter(outputsRoot),
    lifecycle: nodeSessionLifecycleHooks,
    // Node has no per-tenant cloud environments yet — every agent is treated
    // as a local runtime. The package's loadEnvironment hook returns a
    // synthetic snapshot so session create doesn't 404 on missing env_id.
    localRuntimeEnvId: "env-local-runtime",
    loadEnvironment: async ({ environmentId }) => {
      return {
        id: environmentId,
        runtime: "local",
        sandbox_template: null,
      } as unknown as import("@open-managed-agents/shared").EnvironmentConfig;
    },
  }));
  // The parent v1 middleware authenticates the caller (sandbox-gateway) and
  // sets tenant_id; the gateways never take the workspace from the request.
  v1.route("/oma/mcp-proxy", createMcpProxyRoutes(() => mcpProxyPorts));
  v1.route("/oma/inference-proxy", createInferenceProxyRoutes(async (workspaceId,c) => {
    const sessionId = c.req.param("sessionId") ?? "";
    const credential = c.get("auth_credential" as never) as ApiKeyResolution["credential"];
    if (credential?.type !== "environment_work_session") return inferenceProxyPorts;
    const presented = extractHostedInferenceProxyToken(c.req.raw.headers);
    if (presented.status !== "ok") throw new Error("Model credential unavailable");
    const work = await authenticateSandboxToken(managedAcpCapabilities.tokens, {sessionId,token:presented.token,channel:"api"});
    if (work.type === "unavailable") throw new Error("Work model authority unavailable");
    if (work.type !== "accepted") return {...inferenceProxyPorts,budget:()=>({begin:()=>false,complete:()=>{}})};
    if (!work.attempt.attemptId.startsWith("environment-work-claim:")) return inferenceProxyPorts;
    const session = await new SqlSessionSource(sql).find({workspaceId,sessionId});
    if (!session) throw new Error("Work model Session unavailable");
    const model = session.agent.model;
    const card = await modelCardsService.findByModelId({tenantId:workspaceId,modelId:typeof model === "string" ? model : model.id});
    const meter = await new SqlWorkModelEgress(sql, { dialect }).open(work.resolution,card?.archived_at ? null : card?.pricing ?? null);
    return {...inferenceProxyPorts,budget:()=>meter};
  }));
  v1.route("/vaults", managedVaultsRoutes);
  v1.route("/vaults", managedCredentialsRoutes);
  v1.route("/user_profiles", managedUserProfilesRoutes);
  // OpenMA extension, mounted ahead of the legacy Vault routes.
  v1.route("/oma/vaults", managedCapCliDeviceFlowRoutes);
  v1.route("/oma/oauth/cli", managedMcpOAuthCliRoutes);
  v1.route("/oma/oauth", managedMcpOAuthRoutes);
  v1.route("/oma/vaults", buildLegacyVaultRoutes({ services }));
  v1.route("/memory_stores", managedMemoryStoresRoutes);
  v1.route("/memory_stores", managedMemoriesRoutes);
  v1.route("/memory_stores", managedMemoryVersionsRoutes);
  v1.route("/models", managedModelsRoutes);
  v1.route("/oma/memory_stores", buildLegacyMemoryRoutes({ services }));
  v1.route("/skills", managedSkillsRoutes);
  v1.route("/skills", managedSkillVersionsRoutes);
  v1.route("/deployments", managedDeploymentsRoutes);
  v1.route("/deployment_runs", managedDeploymentRunsRoutes);
  v1.route("/environments", managedEnvironmentWorkRoutes);
  v1.route("/dreams", managedDreamsRoutes);
  v1.route("/oma/dreams", buildDreamRoutes({
    services,
    curatorEnv: {
      DREAM_CURATOR_MODE: config.dreamCurator === "dedup" ? "dedup" : undefined,
      resolveCredentials: ({ tenantId, modelId }) =>
        resolveDreamModelCredentials({ workspaceId: tenantId, modelId }),
    },
  }));
  v1.route("/tunnels", managedTunnelsRoutes);
  v1.route("/tunnels", managedTunnelCertificateRoutes);
  v1.route("/oma/me", buildMeRoutes({
    services,
    authDisabled,
    loadTenant: async (tenantId) => {
      const r = await sql
        .prepare(`SELECT id, name FROM "tenant" WHERE id = ?`)
        .bind(tenantId)
        .first<{ id: string; name: string }>();
      return r ?? null;
    },
    listMemberships: async (userId) => {
      const r = await sql
        .prepare(
          `SELECT t.id AS id, t.name AS name, m.role AS role, m.created_at AS created_at
             FROM "membership" m JOIN "tenant" t ON t.id = m.tenant_id
            WHERE m.user_id = ? ORDER BY m.created_at ASC, t.id ASC`,
        )
        .bind(userId)
        .all<{ id: string; name: string; role: string; created_at: number }>();
      return r.results ?? [];
    },
    hasMembership: async (userId, tenantId) => {
      const row = await sql
        .prepare(
          `SELECT 1 AS one FROM membership WHERE user_id = ? AND tenant_id = ? LIMIT 1`,
        )
        .bind(userId, tenantId)
        .first<{ one: number }>();
      return row !== null;
    },
    mintApiKey: (input) => mintApiKeyOnStorage(apiKeyStorage, input),
  }));
  v1.route("/oma/tenants", buildTenantRoutes({ services, memberSql: sql, loadMemberUser: async (id) => {
    const user = auth ? await auth.findUser(id) : null;
    return user ? { name: user.name, email: user.email ?? undefined } : null;
  } }));
  v1.route("/oma/api_keys", buildApiKeyRoutes({ storage: apiKeyStorage }));
  v1.route("/oma/evals", buildEvalRoutes({ evals: evalsService, ...nodeEvalDeps(runtime) }));

  async function countManagedPages(
    load: (cursor?: string) => Promise<{
      items: readonly unknown[];
      nextCursor: string | null;
    }>,
  ): Promise<number> {
    let total = 0;
    let cursor: string | undefined;
    const visited = new Set<string>();

    for (;;) {
      const page = await load(cursor);
      total += page.items.length;
      if (page.nextCursor === null) return total;
      if (visited.has(page.nextCursor)) {
        throw new Error(`Managed stats pagination repeated cursor ${page.nextCursor}`);
      }
      visited.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  // OMA-only stubs used by the self-hosted console.
  v1.route("/oma/skills", buildNodeSkillsRoutes({ db: drizzleDb, blobs: filesBlob }));
  v1.route("/oma/skill-sources", buildSkillSourcesRoutes({
    fetcher: createSourceFetcher({ allowHosts: config.skillSources.allowHosts }),
    kvFor: (tenantId) => new SqlKvStore({ db: drizzleDb, tenantId }),
    skillsFor: (tenantId) => {
      const managedApp = managedPlatform.app({ workspaceId: tenantId });
      return {
        skills: managedApp.port(managedAgentsPortTokens.skills),
        versions: managedApp.port(managedAgentsPortTokens.skillVersions),
      };
    },
  }));
  v1.route("/oma/harnesses", buildHarnessCatalogRoutes(() => getHarnessCatalog()));
  // Operator SANDBOX_IMAGES catalog for `_oma.sandbox_image`; aliases only.
  v1.route("/oma/sandbox_images", buildSandboxImageRoutes(config.sandbox.images ?? EMPTY_SANDBOX_IMAGE_CATALOG));
  v1.get("/oma/runtimes", (c) => c.json({ data: [] }));
  v1.get("/oma/stats", async (c) => {
    const tenantId = c.get("tenant_id");
    const managedApp = managedPlatform.app({ workspaceId: tenantId });
    const managedAgents = managedApp.port(managedAgentsPortTokens.agents);
    const managedEnvironments = managedApp.port(managedAgentsPortTokens.environments);
    const managedSessions = managedSessionsComposition.portsFor(tenantId).sessions;
    const managedSkills = managedPlatform
      .app({ workspaceId: tenantId })
      .port(managedAgentsPortTokens.skills);
    const managedVaults = managedPlatform
      .app({ workspaceId: tenantId })
      .port(managedAgentsPortTokens.vaults);
    const [
      agents,
      sessions,
      environments,
      vaults,
      skills,
      modelCards,
      apiKeys,
    ] = await Promise.all([
      countManagedPages(async (cursor) => {
        const result = await managedAgents.listAgents({
          pageSize: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (result.type !== "page") throw new Error(result.message);
        return { items: result.page.agents, nextCursor: result.page.nextCursor };
      }),
      countManagedPages(async (cursor) => {
        const result = await managedSessions.listSessions({
          pageSize: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (result.type !== "page") throw new Error(result.message);
        return { items: result.page.sessions, nextCursor: result.page.nextCursor };
      }),
      countManagedPages(async (cursor) => {
        const result = await managedEnvironments.listEnvironments({
          pageSize: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (result.type !== "page") throw new Error(result.message);
        return { items: result.page.environments, nextCursor: result.page.nextCursor };
      }),
      countManagedPages(async (cursor) => {
        const result = await managedVaults.listVaults({
          pageSize: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (result.type !== "page") throw new Error(result.message);
        return { items: result.page.vaults, nextCursor: result.page.nextCursor };
      }),
      countManagedPages(async (cursor) => {
        const result = await managedSkills.listSkills({
          pageSize: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (result.type !== "page") throw new Error(result.message);
        return { items: result.page.skills, nextCursor: result.page.nextCursor };
      }),
      modelCardsService.list({ tenantId }),
      apiKeyStorage.listByTenant(tenantId),
    ]);

    return c.json({
      agents,
      sessions,
      environments,
      vaults,
      skills,
      model_cards: modelCards.filter((card) => card.archived_at === null).length,
      api_keys: apiKeys.length,
    });
  });
  v1.route("/environments", managedEnvironmentsRoutes);
  v1.route("/oma/environments", buildLegacyEnvironmentRoutes({
    environments: environmentsService,
    sessions: sessionsService,
  }));
  v1.route("/files", managedFilesRoutes);
  v1.route("/oma/model_cards", buildModelCardRoutes({ modelCards: modelCardsService }));
  v1.route("/oma/models", buildOmaModelsHttpRoutes({
    fetch: (input, init) => fetch(input, init),
  }));
  v1.get("/oma/integrations/github/credentials", (c) => c.json({ data: [] }));
  v1.get("/oma/integrations/linear/credentials", (c) => c.json({ data: [] }));
  v1.get("/oma/integrations/slack/credentials", (c) => c.json({ data: [] }));

  // Real integration CRUD + lookup (linear/github/slack publications,
  // installations, dispatch rules). Active only when PLATFORM_ROOT_SECRET is
  // set — otherwise the routes 503 with a remediation message. Install-proxy
  // endpoints (start-a1 / credentials / handoff-link / personal-token) return
  // 503 because the OAuth/install gateway is not yet ported to Node (P4
  // follow-up); the read endpoints work standalone.
  // Real integration CRUD + lookup (linear/github/slack publications,
  // installations, dispatch rules). Active only when PLATFORM_ROOT_SECRET is
  // set — otherwise the routes 503 with a remediation message. The
  // install-proxy endpoints (start-a1 / credentials / handoff-link /
  // personal-token) call into the in-process InstallBridge, mirroring the
  // CF /linear/publications/* etc. wire shapes verbatim.
  const integrationsInternalToken = config.integrationsInternalToken ?? null;
  const gatewayOrigin = config.http.gatewayOrigin;
  let installBridge: NodeInstallBridge | null = null;
  if (platformRootSecret) {
    installBridge = new NodeInstallBridge({
      sql,
      db: drizzleDb,
      platformRootSecret,
      gatewayOrigin: gatewayOrigin.replace(/\/+$/, ""),
      vaults: vaultService,
      credentials: credentialService,
      sessions: sessionsService,
      agents: agentStore,
      resolveTenantId: async (userId) => {
        const row = await sql
          .prepare(
            `SELECT tenant_id FROM membership WHERE user_id = ? ORDER BY created_at ASC, tenant_id ASC LIMIT 1`,
          )
          .bind(userId)
          .first<{ tenant_id: string }>();
        return row?.tenant_id ?? null;
      },
      appendUserEvent: async (sessionId, _tenantId, _agentId, event) => {
        // Webhook → session-resume drives the same NodeSessionRouter the
        // public POST /v1/sessions/:id/events route uses, so the harness
        // wakes up via the existing event-driven runtime.
        await sessionRouter.appendEvent(sessionId, event);
      },
    });
  }

  // Feishu WebSocket long-connection runner — the production ingest path for
  // Feishu and the driver of the `credentials_filled / awaiting_install → live`
  // status flip. The bot dials OUT, so (unlike the legacy HTTP webhook) no
  // public URL is needed. Opt-in (`FEISHU_WS_RUNNER=1`) until it has been
  // exercised against real Feishu app credentials — otherwise a stale
  // publication with fake creds would dial out and backoff-loop on every boot.
  if (
    ownsLongLivedProcesses
    && platformRootSecret
    && installBridge
    && config.feishuWsRunner
  ) {
    try {
      const { startFeishuWsRunner } = await import("../lib/ws-feishu-runner.js");
      const feishuContainer = installBridge.buildContainers().feishu;
      const feishuProvider = buildNodeProvidersForRequest(installBridge, gatewayOrigin).feishu;
      // HTTP adapter for the automatic-egress send path (FeishuApiClient). One
      // instance serves all Feishu Apps; the client mints/caches its own token.
      const feishuHttp = new WorkerHttpClient();
      // Wire the live Feishu agent tools (send/read) into the harness tool map
      // for Feishu-backed sessions. Same publication repo + HTTP adapter as the
      // runner — the WS runner is the only ingest path that produces Feishu
      // sessions, so this is the only place that needs configuring.
      configureFeishuAgentTools({
        reader: sqlSessionMetadataReader(sql),
        pubs: feishuContainer.feishuPublications,
        http: feishuHttp,
      });
      feishuRunner = await startFeishuWsRunner({
        sql,
        pubs: feishuContainer.feishuPublications,
        installations: feishuContainer.feishuInstallations,
        webhookEvents: feishuContainer.webhookEvents,
        provider: feishuProvider,
        hub,
        http: feishuHttp,
      });
      disposables.add("feishu_runner", () => feishuRunner?.stop());
    } catch (err) {
      logger.warn(
        { err, op: "main-node.feishu_ws_runner_start_failed" },
        "feishu ws runner failed to start",
      );
    }
  }

  if (platformRootSecret) {
    const integrationsRepoEnv: NodeReposEnv = {
      sql,
      db: drizzleDb,
      PLATFORM_ROOT_SECRET: platformRootSecret,
    };
    v1.route(
      "/oma/integrations",
      buildIntegrationsRoutes({
        bags: () => {
          const repos = buildNodeRepos(integrationsRepoEnv);
          const slackCrypto = secrets!.cipherFor("integrations.tokens");
          const slackIds = new CryptoIdGenerator();
          return {
            linear: {
              installations: repos.linearInstallations,
              publications: repos.linearPublications,
              apps: repos.apps,
              dispatchRules: repos.dispatchRules,
            },
            github: {
              installations: repos.githubInstallations,
              publications: repos.githubPublications,
              githubApps: repos.githubApps,
            },
            slack: {
              installations: new SqlSlackInstallationRepo(drizzleDb, slackCrypto, slackIds),
              publications: new SqlSlackPublicationRepo(drizzleDb, slackIds, slackCrypto),
              apps: new SqlSlackAppRepo(drizzleDb, slackCrypto, slackIds),
            },
            feishu: {
              installations: new SqlFeishuInstallationRepo(drizzleDb, slackCrypto, slackIds),
              publications: new SqlFeishuPublicationRepo(drizzleDb, slackIds, slackCrypto),
            },
          };
        },
        installProxy: installBridge ? bridgeAsInstallProxy(installBridge) : null,
      }),
    );
  }

  // ── Files API (subset of apps/main/src/routes/files.ts) ──
  //
  // CF mounts a richer files surface with synthesized session-output ids
  // and multipart upload; Node ships the read-side equivalent so the SDK
  // + console can list, download, and delete files. Uploads still go via
  // POST /v1/sessions/:id/files (lifecycle.promoteSandboxFile) and the
  // CF-only POST /v1/files (multipart upload from the browser) — that
  // route can be ported when console upload UX needs it.
  v1.get("/oma/files", async (c) => {
    const t = c.var.tenant_id;
    const scopeId = c.req.query("scope_id") ?? undefined;
    const limitParam = c.req.query("limit");
    let requested = limitParam ? parseInt(limitParam, 10) : 100;
    if (isNaN(requested) || requested < 1) requested = 100;
    if (requested > 1000) requested = 1000;
    if (scopeId) {
      const page = await filesService.listUnifiedPage({
        tenantId: t,
        scopeId,
        limit: requested,
        order: c.req.query("order") === "asc" ? "asc" : "desc",
        cursor: c.req.query("cursor"),
        beforeId: c.req.query("before_id"),
        afterId: c.req.query("after_id"),
        outputs: createFsSessionOutputSource(outputsRoot),
      });
      if (!page.ok) return c.json({ error: unifiedPageErrorMessage(page.error) }, 400);
      return c.json(unifiedPageHttpBody(page));
    }
    // Unscoped lists stay on the pre-existing Node contract: one page,
    // `has_more: false`, and `before_id` / `after_id` / `order` / `cursor`
    // are ignored. Cloudflare's unscoped route still honors those params;
    // do not "align" this branch without a client that pages it.
    const rows = await filesService.list({
      tenantId: t,
      sessionId: scopeId,
      limit: requested,
    });
    return c.json({ data: rows.map(toFileRecord), has_more: false });
  });
  v1.get("/oma/files/:id/content", async (c) => {
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const decoded = decodeOutputId(id);
    if (decoded) {
      if (!isSafeOutputFilename(decoded.filename)) {
        return c.json({ error: "File not found" }, 404);
      }
      const obj = await sessionOutputs.read(t, decoded.sessionId, decoded.filename);
      if (!obj) return c.json({ error: "File content not found" }, 404);
      return new Response(obj.body, {
        headers: { "Content-Type": obj.contentType },
      });
    }
    const row = await filesService.get({ tenantId: t, fileId: id });
    if (!row) return c.json({ error: "File not found" }, 404);
    if (!row.downloadable) return c.json({ error: "This file is not downloadable" }, 403);
    const obj = await filesBlob.get(row.r2_key);
    if (!obj) return c.json({ error: "File content not found" }, 404);
    return new Response(obj.body, {
      headers: { "Content-Type": row.media_type },
    });
  });
  v1.get("/oma/files/:id", async (c) => {
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const decoded = decodeOutputId(id);
    if (decoded) {
      if (!isSafeOutputFilename(decoded.filename)) {
        return c.json({ error: "File not found" }, 404);
      }
      const listed = await sessionOutputs.list(t, decoded.sessionId);
      const hit = listed?.find((entry) => entry.filename === decoded.filename);
      if (!hit) return c.json({ error: "File not found" }, 404);
      return c.json({
        id,
        type: "file",
        filename: hit.filename,
        media_type: hit.media_type,
        size_bytes: hit.size_bytes,
        created_at: hit.uploaded_at,
        scope_id: decoded.sessionId,
        scope: { type: "session", id: decoded.sessionId },
        downloadable: true,
      });
    }
    const row = await filesService.get({ tenantId: t, fileId: id });
    if (!row) return c.json({ error: "File not found" }, 404);
    return c.json(toFileRecord(row));
  });
  v1.delete("/oma/files/:id", async (c) => {
    try {
      const deleted = await filesService.delete({
        tenantId: c.var.tenant_id,
        fileId: c.req.param("id"),
      });
      await filesBlob.delete(deleted.r2_key).catch(() => undefined);
      return c.json({ type: "file_deleted", id: deleted.id });
    } catch (err) {
      if ((err as { code?: string }).code === "file_not_found") {
        return c.json({ error: "File not found" }, 404);
      }
      throw err;
    }
  });

  // ── Session ↔ memory_store binding (Node-specific; not in package yet) ──
  v1.post("/oma/sessions/:id/memory_stores", async (c) => {
    const sid = c.req.param("id");
    const session = await sql
      .prepare(`SELECT id FROM sessions WHERE tenant_id = ? AND id = ?`)
      .bind(c.var.tenant_id, sid)
      .first();
    if (!session) return c.json({ error: "Session not found" }, 404);
    const body = await c.req.json<{ store_id: string; access?: string }>();
    if (!body.store_id) return c.json({ error: "store_id is required" }, 400);
    const store = await memoryService.getStore({
      tenantId: c.var.tenant_id,
      storeId: body.store_id,
    });
    if (!store) return c.json({ error: "Memory store not found" }, 404);
    const access = body.access === "read_only" ? "read_only" : "read_write";
    await sql
      .prepare(
        `INSERT INTO session_memory_stores (session_id, store_id, access, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, store_id) DO UPDATE SET access = excluded.access`,
      )
      .bind(sid, body.store_id, access, Date.now())
      .run();
    return c.json({ session_id: sid, store_id: body.store_id, access }, 201);
  });
  v1.get("/oma/sessions/:id/memory_stores", async (c) => {
    const r = await sql
      .prepare(
        `SELECT store_id, access, created_at FROM session_memory_stores WHERE session_id = ?`,
      )
      .bind(c.req.param("id"))
      .all<{ store_id: string; access: string; created_at: number }>();
    return c.json({ data: r.results ?? [] });
  });

  app.route("/v1", v1);
  mountKimiKhaCompat(app, config.http.kimiKhaCompat, (request, options) =>
    app.fetch(request, { khaRequireRunningInterrupt: options?.requireRunningInterrupt }));
  app.route("/openai", buildNodeOpenAIAgentsRoutes({
    authMiddleware: authMw,
    portFor: (workspaceId) => {
      const application = managedPlatform.app({ workspaceId });
      const credentialApplication = managedPlatform.app({ workspaceId });
      const native = managedSessionsComposition.portsFor(workspaceId);
      const agents = application.port(managedAgentsPortTokens.agents);
      const environments = application.port(managedAgentsPortTokens.environments);
      const files = application.port(managedAgentsPortTokens.files);
      const runtime = createNodeOpenAIAgentsRuntime({
        environments, sessions: native.sessions, secrets: openAIAgentsSecrets,
        connectedSandbox: sessionId => managedRuntimeRunner.connectedSandbox({ workspaceId, sessionId }),
      });
      const resources = createResourcesHandler({
        agents, environments, files, secrets: openAIAgentsSecrets, runtime: runtime.files,
        vaults: credentialApplication.port(managedAgentsPortTokens.vaults),
        credentials: credentialApplication.port(managedAgentsPortTokens.credentials),
      });
      const artifacts = createArtifactsHandler({
        files,
        requireSession: async sessionId => {
          const found = await native.sessions.retrieveSession({ sessionId });
          if (found.type !== "found") throw new OpenAIAgentsProtocolError(404, "Session not found");
        },
      });
      const sessions = createSessionsHandler({
        workspaceId, sessions: native.sessions, sessionEvents: native.sessionEvents,
        history: new SessionRuntimeHistoryApplicationService({ workspaceId, source: managedRuntimeReaders.history }),
        mapping: createManagedSessionMapping({ agents, environments, resources, secrets: openAIAgentsSecrets, runtime: runtime.mapping }),
        resources: { execute: artifacts },
      });
      return { execute: request => request.operation.startsWith("sessions.") ? sessions.execute(request) : resources(request) };
    },
  }));

  // ─── OpenMatter (apps/matter), for the Console ──────────────────────────
  // Signed-in users only; Matter learns the tenant and user from trusted
  // proxy headers. Unconfigured: a JSON 404 (never the SPA's index.html).
  app.use("/matter/*", authMw);
  if (config.http.matter) {
    app.route("/matter", buildMatterProxyRoutes(config.http.matter));
    // GitLab calls these directly; Matter checks the per-connection secret.
    app.route("/webhooks/gitlab", buildMatterWebhookRoutes(config.http.matter));
  } else {
    app.all("/matter/*", (c) => c.json({ error: "matter_not_configured" }, 404));
  }

  // ─── Integrations gateway (OAuth callbacks, setup pages, Linear MCP,
  // GitHub internal refresh, webhooks) — mounted on `app` (NOT under /v1)
  // because the upstream OAuth/webhook URLs are at /linear/oauth/...,
  // /linear-setup/..., /linear/webhook/..., etc. Active only when
  // PLATFORM_ROOT_SECRET is set (encryption requires it). The bridge
  // constructs providers per-request off the same Container builder used
  // by the read-side routes, so a write hits the same underlying tables.
  if (installBridge) {
    const containers = installBridge.buildContainers();
    app.route(
      "/",
      buildIntegrationsGatewayRoutes({
        installBridge,
        jwt: containers.linear.jwt,
        webhooks: {
          linear: (req) => buildNodeProvidersForRequest(installBridge!, gatewayOrigin).linear.handleWebhook(req),
          github: (req) => buildNodeProvidersForRequest(installBridge!, gatewayOrigin).github.handleWebhook(req),
          slack: (req) => buildNodeProvidersForRequest(installBridge!, gatewayOrigin).slack.handleWebhook(req),
        },
        internalSecret: integrationsInternalToken,
        // Node has no per-tenant rate-limit binding by default; soft-pass.
        rateLimit: undefined,
      }),
    );
  }

  // oma-cap-adapter wire — exposes a Resolver against the in-process vault
  // services so a future Node outbound proxy (mirroring CF's mcp-proxy) can
  // inject cap_cli credentials into sandbox traffic. Wired here at the
  // services construction site so the resolver is available even before
  // the outbound surface lands.
  const _capResolver = new OmaVaultResolver({
    sessions: {
      get: ({ tenantId, sessionId }) => sessionsService.get({ tenantId, sessionId }) as never,
    },
    credentials: {
      listByVaults: ({ tenantId, vaultIds }) =>
        credentialService.listByVaults({ tenantId, vaultIds }) as never,
      update: ({ tenantId, vaultId, credentialId, auth }) =>
        credentialService.update({ tenantId, vaultId, credentialId, auth }) as never,
      create: ({ tenantId, vaultId, displayName, auth }) =>
        credentialService.create({ tenantId, vaultId, displayName, auth }) as never,
    },
  });
  void _capResolver;

  // ── Console branding (optional) ──
  // Served whether or not this process serves the console, so a console on
  // another origin (or the Vite dev server's proxy) can read it too.
  const brandingDir = config.http.brandingDir;
  const branding = brandingDir ? loadConsoleBranding(brandingDir) : null;
  if (brandingDir && branding) {
    const brandingRoot = staticRoot(brandingDir);
    app.get(`${BRANDING_PATH}/branding.json`, (c) =>
      c.json(branding, 200, { "cache-control": "no-cache" }),
    );
    app.get(`${BRANDING_PATH}/*`, async (c, next) => {
      const name = c.req.path.slice(BRANDING_PATH.length + 1);
      if (!safeBrandingFile(name)) return c.json({ error: "not found" }, 404);
      return serveStatic({
        root: brandingRoot,
        rewriteRequestPath: (path) => path.slice(BRANDING_PATH.length),
      })(c, next);
    });
    logger.info({ op: "main-node.console_branding", dir: brandingDir, product_name: branding.product_name }, "console branding served");
  }

  // ── Console UI (optional) ──
  const consoleDir = config.http.consoleDir;
  if (consoleDir) {
    const cwd = process.cwd();
    const rootRel = consoleDir.startsWith("/")
      ? relative(cwd, consoleDir)
      : consoleDir;
    // With branding, index.html carries the title, favicon, and stylesheet
    // so the first paint is already branded.
    let brandedIndex: string | null = null;
    const indexHtml = branding
      ? () => (brandedIndex ??= brandIndexHtml(readFileSync(join(consoleDir, "index.html"), "utf8"), branding))
      : null;
    if (indexHtml) {
      app.get("/", (c) => c.html(indexHtml()));
      app.get("/index.html", (c) => c.html(indexHtml()));
    }
    app.use("/*", serveStatic({ root: rootRel }));
    // SPA fallback for client-side routes ONLY. Never serve index.html for
    // API/auth/health paths — a missing /v1/* handler used to fall through
    // here and the console would fail with
    // `Unexpected token '<' ... is not valid JSON` (HTML parsed as JSON).
    app.get("/*", async (c, next) => {
      const p = c.req.path;
      if (
        p === "/health" ||
        p.startsWith("/v1/") ||
        p.startsWith("/auth") ||
        p.startsWith("/linear") ||
        p.startsWith("/github") ||
        p.startsWith(BRANDING_PATH)
      ) {
        return next();
      }
      if (indexHtml) return c.html(indexHtml());
      return serveStatic({ root: rootRel, path: "index.html" })(c, next);
    });
    logger.info({ op: "main-node.console_ui", dir: consoleDir, cwd_rel: rootRel }, "console UI served");
  }

  app.notFound((c) => c.json({ error: "not found" }, 404));
  app.onError((err, c) => {
    logger.error({ err, op: "main-node.unhandled" }, "unhandled error");
    return c.json({ error: "internal_error", message: err.message }, 500);
  });

  return app;
}

// ─── Helpers ─────────────────────────────────────────────────────────────

/**
 * In-process forwarder for the package's `installProxy` deps. Each subpath
 * (e.g. "linear/publications/start-a1") routes to bridge.startInstallation.
 * Mirrors apps/main/src/routes/integrations.ts but skips the
 * INTEGRATIONS.fetch hop.
 *
 * Linear's publication-first endpoints use distinct subpath shapes:
 *   - POST  linear/publications                       → mode='create-publication'
 *   - PATCH linear/publications/<id>/credentials      → mode='submit-credentials-pub'
 * Slack/GitHub continue using the legacy /start-a1, /credentials,
 * /handoff-link variants until they ship their own publication-first
 * refactors.
 */
function bridgeAsInstallProxy(bridge: NodeInstallBridge): InstallProxyForwarder {
  return {
    async forward({ subpath, body, method }) {
      // Linear publication-first endpoints first — they share a subpath
      // prefix with the legacy ones so order matters.
      const newPub = /^linear\/publications$/.exec(subpath);
      if (newPub && method === "POST") {
        const result = await bridge.startInstallation!({
          provider: "linear",
          mode: "create-publication",
          body: (body ?? {}) as Record<string, unknown>,
        });
        return new Response(JSON.stringify(result.body), {
          status: result.status,
          headers: { "content-type": "application/json" },
        });
      }
      const newCreds = /^linear\/publications\/([^/]+)\/credentials$/.exec(subpath);
      if (newCreds && (method === "PATCH" || method === "POST")) {
        const result = await bridge.startInstallation!({
          provider: "linear",
          mode: "submit-credentials-pub",
          body: { ...(body ?? {}), publicationId: newCreds[1] } as Record<string, unknown>,
        });
        return new Response(JSON.stringify(result.body), {
          status: result.status,
          headers: { "content-type": "application/json" },
        });
      }

      // Form-token reissue (wizard resume path): `<provider>/publications/<id>/form-token`.
      // Has a dynamic :id segment so it can't fold into the static-mode regex below —
      // handle it first and inject the id as body.publicationId (the bridge's
      // `form-token` mode reads it). Mounted for slack/github/feishu; linear returns
      // 410 inside the bridge.
      const formTokenRe = /^([^/]+)\/publications\/([^/]+)\/form-token$/.exec(subpath);
      // The http-routes forwarder omits `method` on this path; the CF
      // counterpart defaults to POST (apps/main/src/routes/integrations.ts)
      // — mirror that here so wizard refresh-resume works on Node.
      if (formTokenRe && (method ?? "POST") === "POST") {
        const result = await bridge.startInstallation!({
          provider: formTokenRe[1] as "linear" | "github" | "slack" | "feishu",
          mode: "form-token",
          body: {
            ...(body ?? {}),
            publicationId: formTokenRe[2],
          } as Record<string, unknown>,
        });
        return new Response(JSON.stringify(result.body), {
          status: result.status,
          headers: { "content-type": "application/json" },
        });
      }

      const m = /^([^/]+)\/publications\/(start-a1|credentials|handoff-link|personal-token)$/.exec(
        subpath,
      );
      if (!m) {
        return new Response(
          JSON.stringify({ error: `unsupported install proxy subpath: ${subpath}` }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      const [, provider, mode] = m;
      const result = await bridge.startInstallation!({
        provider: provider as "linear" | "github" | "slack" | "feishu",
        mode: mode as "start-a1" | "credentials" | "handoff-link" | "personal-token",
        body: (body ?? {}) as Record<string, unknown>,
      });
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    },
  };
}
