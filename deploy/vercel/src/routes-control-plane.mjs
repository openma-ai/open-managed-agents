/**
 * Open Managed Agents v2 — Control-Plane Hono Routes (Models, Environments,
 * Single-Flight Environment Builds, White-Box Governance Quota/Pricing, & Workflow Runs).
 *
 * Single source of truth (`deploy/shared/routes-control-plane.mjs`, synced zero-drift into both
 * `deploy/vercel/src/routes-control-plane.mjs` and `deploy/cloudflare/src/routes-control-plane.mjs`).
 */

import { CORS_HEADERS, errorResp, jsonResp, nextId, normalizeMemoryPath } from "./auth-shell.mjs";
import {
  initialMachine as initialTunnelMachine,
  tryStep as tryStepTunnel,
  checkInvariants as checkTunnelLifecycleInvariants,
} from "./tunnel-lifecycle-fsm.mjs";
import {
  tryStep as tryStepMatterDeploy,
  checkInvariants as checkMatterDeployInvariants,
} from "./matter-deployment-fsm.mjs";
import {
  initialMachine as initialDreamMachine,
  tryStep as tryStepDream,
  checkInvariants as checkDreamInvariants,
} from "./dream-consolidation-fsm.mjs";

export function registerControlPlaneRoutes(app, ctx) {
  const { env = {}, dispatchWasm, getStorage, afterUserEventsAppend = null } = ctx;

  // 3b. Models catalog (`/v1/models`, `/v1/models/:modelId`) — 100% Ring 1 WASM parity
  app.get("/v1/models", (c) => {
    const url = new URL(c.req.url);
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw !== null ? Number(limitRaw) : undefined;
    const lifecycle = url.searchParams.getAll("lifecycle[]");
    const { parsed } = dispatchWasm({
      op: "list_models",
      after_id: url.searchParams.get("after_id") || null,
      before_id: url.searchParams.get("before_id") || null,
      limit: Number.isFinite(limit) ? limit : null,
      lifecycle: lifecycle.length > 0 ? lifecycle : null,
    });
    if (!parsed.ok) return errorResp(500, "wasm_error", parsed.error || "list_models failed");
    return jsonResp(parsed.result, 200);
  });

  app.get("/v1/models/:modelId", (c) => {
    const modelId = c.req.param("modelId");
    const { parsed } = dispatchWasm({ op: "get_model", model_id: modelId });
    if (!parsed.ok) return errorResp(404, "not_found", `model '${modelId}' was not found`);
    return jsonResp(parsed.result, 200);
  });

  // 3c. Environments Control Plane (`/v1/environments` backed by generic `bonds` table)
  const ENV_TEMPLATE_BOND_KIND = "environment_template";
  const bondToEnvJson = (b) => {
    const cfg = b.config || {};
    const archivedAt =
      b.status === "archived"
        ? new Date(Number(cfg.archived_at_ms ?? b.updated_at_ms)).toISOString()
        : null;
    const out = {
      id: b.bond_id,
      type: "environment",
      workspace_id: b.workspace_id,
      name: cfg.name || b.bond_id,
      description: cfg.description ?? null,
      config: cfg.config ?? { type: "cloud" },
      metadata: cfg.metadata ?? {},
      scope: cfg.scope ?? null,
      prep_strategy: cfg.prep_strategy ?? "build_kit_first",
      status: b.status,
      archived_at: archivedAt,
      created_at: new Date(b.created_at_ms).toISOString(),
      updated_at: new Date(b.updated_at_ms).toISOString(),
      created_at_ms: b.created_at_ms,
      updated_at_ms: b.updated_at_ms,
    };
    if (cfg._oma != null) out._oma = cfg._oma;
    return out;
  };

  app.post("/v1/environments", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "environment name cannot be empty");
    const now = Date.now();
    const envConfig = req.config ?? {
      type: "cloud",
      networking: { type: "unrestricted" },
      packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
    };
    const storedCfg = {
      name,
      description: req.description ?? null,
      config: envConfig,
      metadata: req.metadata && typeof req.metadata === "object" ? req.metadata : {},
      scope: req.scope ?? null,
      prep_strategy: req.prep_strategy || "build_kit_first",
    };
    if (req._oma !== undefined) storedCfg._oma = req._oma;
    const saved = await storage.upsertBond({
      workspace_id: principal.workspaceId,
      bond_id: req.environment_id || nextId("env"),
      kind: ENV_TEMPLATE_BOND_KIND,
      endpoint: envConfig?.type || "cloud",
      config: storedCfg,
      status: "active",
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(bondToEnvJson(saved), 201);
  });

  app.get("/v1/environments", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const inc = (new URL(c.req.url).searchParams.get("include_archived") || "").toLowerCase();
    const includeArchived = inc === "true" || inc === "1";
    const bonds = await storage.listBonds(principal.workspaceId);
    const data = bonds
      .filter((b) => b.kind === ENV_TEMPLATE_BOND_KIND)
      .filter((b) => includeArchived || b.status !== "archived")
      .map(bondToEnvJson);
    return jsonResp({ data, next_page: null });
  });

  app.get("/v1/environments/:envId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("envId"));
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    return jsonResp(bondToEnvJson(b));
  });

  const updateEnvironmentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("envId"));
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    const req = await c.req.json().catch(() => ({}));
    const nextCfg = { ...(b.config || {}) };
    let endpoint = b.endpoint;
    if (req.name !== undefined) {
      const n = String(req.name ?? "").trim();
      if (!n) return errorResp(400, "invalid_request", "environment name cannot be empty");
      nextCfg.name = n;
    }
    if (req.description !== undefined) nextCfg.description = req.description;
    if (req.config !== undefined) {
      nextCfg.config = req.config;
      if (req.config?.type) endpoint = req.config.type;
    }
    if (req.metadata !== undefined) nextCfg.metadata = req.metadata;
    if (req.scope !== undefined) nextCfg.scope = req.scope;
    if (req.prep_strategy !== undefined) nextCfg.prep_strategy = req.prep_strategy;
    if (req._oma !== undefined) nextCfg._oma = req._oma;
    const saved = await storage.upsertBond({
      ...b,
      endpoint,
      config: nextCfg,
      updated_at_ms: Date.now(),
    });
    return jsonResp(bondToEnvJson(saved));
  };
  app.post("/v1/environments/:envId", updateEnvironmentHandler);
  app.patch("/v1/environments/:envId", updateEnvironmentHandler);

  app.post("/v1/environments/:envId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("envId"));
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    const now = Date.now();
    const nextCfg = { ...(b.config || {}) };
    if (b.status !== "archived") nextCfg.archived_at_ms = now;
    const saved = await storage.upsertBond({
      ...b,
      status: "archived",
      config: nextCfg,
      updated_at_ms: now,
    });
    return jsonResp(bondToEnvJson(saved));
  });

  app.delete("/v1/environments/:envId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const envId = c.req.param("envId");
    const b = await storage.getBond(principal.workspaceId, envId);
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    await storage.deleteBond(principal.workspaceId, envId);
    return jsonResp({ id: envId, type: "environment_deleted", deleted: true });
  });

  app.post("/v1/environments/:envId/plan-layers", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("envId"));
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    const req = await c.req.json().catch(() => ({}));
    const storedCfg = b.config || {};
    const imageAlias = storedCfg._oma?.sandbox_image || null;
    const { parsed } = dispatchWasm({
      op: "plan_env_layers",
      request: {
        workspace_id: principal.workspaceId,
        provider: req.provider || b.endpoint || "cloud",
        base_image: req.base_image || imageAlias || "openma-base:latest",
        image_alias: imageAlias,
        arch: req.arch || null,
        strategy: req.strategy || storedCfg.prep_strategy || "build_kit_first",
        sandbox_native_available: req.sandbox_native_available ?? false,
        buildkit_available: req.buildkit_available ?? true,
        packages: storedCfg.config?.packages || {},
        github_repos: Array.isArray(req.github_repos) ? req.github_repos : [],
      },
    });
    if (!parsed.ok) return errorResp(400, "invalid_layer_plan", parsed.error || "invalid layer plan");
    return jsonResp(parsed.result, 200);
  });

  // First-Class `environment_build` (`envb_*`) Entity — Single-Flight BuildKit / Snapshot
  const ENV_BUILD_BOND_KIND = "environment_build";
  const formatEnvBuildJson = (rec, singleFlightDeduped = undefined) => {
    const out = {
      ...rec,
      created_at: new Date(rec.created_at_ms).toISOString(),
      updated_at: new Date(rec.updated_at_ms).toISOString(),
      completed_at: rec.completed_at_ms != null ? new Date(rec.completed_at_ms).toISOString() : null,
      archived_at: rec.archived_at_ms != null ? new Date(rec.archived_at_ms).toISOString() : null,
    };
    if (singleFlightDeduped !== undefined) {
      out.single_flight_deduped = singleFlightDeduped;
    }
    return out;
  };
  const bondToEnvBuild = (b) => (b && b.kind === ENV_BUILD_BOND_KIND && b.config ? b.config : null);
  const envBuildToBond = (rec) => ({
    workspace_id: rec.workspace_id,
    bond_id: rec.id,
    kind: ENV_BUILD_BOND_KIND,
    endpoint: rec.top_layer_key,
    config: rec,
    status: rec.status,
    created_at_ms: rec.created_at_ms,
    updated_at_ms: rec.updated_at_ms,
  });

  const createEnvBuildInner = async (c, envId, req) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const envBond = await storage.getBond(principal.workspaceId, envId);
    if (!envBond || envBond.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    if (envBond.status === "archived") {
      return errorResp(409, "environment_archived", "cannot build an archived environment");
    }
    const storedCfg = envBond.config || {};
    const imageAlias = storedCfg._oma?.sandbox_image || null;
    const rawRepos = Array.isArray(req?.github_repos) ? req.github_repos : [];
    const { parsed: planParsed } = dispatchWasm({
      op: "plan_env_layers",
      request: {
        workspace_id: principal.workspaceId,
        provider: req?.provider || envBond.endpoint || "cloud",
        base_image: req?.base_image || imageAlias || "openma-base:latest",
        image_alias: imageAlias,
        arch: req?.arch || null,
        strategy: req?.strategy || storedCfg.prep_strategy || "build_kit_first",
        sandbox_native_available: req?.sandbox_native_available ?? false,
        buildkit_available: req?.buildkit_available ?? true,
        packages: storedCfg.config?.packages || {},
        github_repos: rawRepos,
      },
    });
    if (!planParsed.ok) {
      return errorResp(400, "invalid_layer_plan", planParsed.error || "invalid layer plan");
    }
    const plan = planParsed.result;
    const lastLayer = plan.layers[plan.layers.length - 1];
    const parentLayerKey = lastLayer?.parent_layer_key ?? null;
    const sanitizedRepos = plan.layers
      .filter((l) => l.kind === "github_repo_overlay")
      .map((l) => ({
        url: l.descriptor?.url,
        resolved_commit_sha: l.descriptor?.resolved_commit_sha,
        requested_ref: l.descriptor?.requested_ref ?? null,
        mount_path: l.descriptor?.mount_path,
        is_private: Boolean(l.descriptor?.is_private ?? true),
      }));

    const allBonds = await storage.listBonds(principal.workspaceId);
    const existingBuilds = allBonds.map(bondToEnvBuild).filter(Boolean);
    const now = Date.now();

    if (!plan.skip_layer_cache && !req?.force_rebuild) {
      const hit = existingBuilds.find(
        (b) =>
          b.environment_id === envId &&
          b.top_layer_key === plan.top_layer_key &&
          b.backend === plan.effective_backend &&
          (b.status === "building" || b.status === "ready"),
      );
      if (hit) {
        const updated = {
          ...hit,
          cache_hits: Number(hit.cache_hits || 0) + 1,
          updated_at_ms: now,
        };
        await storage.upsertBond(envBuildToBond(updated));
        return jsonResp(formatEnvBuildJson(updated, true), 200);
      }
    }

    const parentBuildId =
      req?.parent_build_id ||
      (parentLayerKey
        ? existingBuilds.find(
            (b) =>
              b.environment_id === envId &&
              b.top_layer_key === parentLayerKey &&
              (b.status === "building" || b.status === "ready"),
          )?.id || null
        : null);

    let rec = {
      id: req?.build_id || nextId("envb"),
      type: "environment_build",
      workspace_id: principal.workspaceId,
      environment_id: envId,
      parent_build_id: parentBuildId,
      strategy: plan.strategy,
      backend: plan.effective_backend,
      status: "building",
      top_layer_key: plan.top_layer_key,
      parent_layer_key: parentLayerKey,
      skip_layer_cache: Boolean(plan.skip_layer_cache),
      layers: plan.layers,
      github_repos: sanitizedRepos,
      artifact_ref: null,
      secrets_scrubbed: false,
      build_epoch: 1,
      cache_hits: 0,
      error_message: null,
      metadata: req?.metadata && typeof req.metadata === "object" ? req.metadata : {},
      created_at_ms: now,
      updated_at_ms: now,
      completed_at_ms: null,
      archived_at_ms: null,
    };

    if (req?.artifact_ref !== undefined && req?.artifact_ref !== null) {
      const { parsed: tr } = dispatchWasm({
        op: "transition_env_build",
        build: rec,
        next_status: "ready",
        artifact_ref: String(req.artifact_ref),
        secrets_scrubbed: req.secrets_scrubbed ?? true,
        now_ms: now,
      });
      if (!tr.ok) {
        return errorResp(400, "invalid_build_transition", tr.error || "invalid build transition");
      }
      rec = tr.result;
    }

    await storage.upsertBond(envBuildToBond(rec));
    return jsonResp(formatEnvBuildJson(rec, false), 201);
  };

  app.post("/v1/environments/:envId/builds", async (c) => {
    const req = await c.req.json().catch(() => ({}));
    return createEnvBuildInner(c, c.req.param("envId"), req);
  });

  app.post("/v1/environment_builds", async (c) => {
    const req = await c.req.json().catch(() => ({}));
    const envId = String(req?.environment_id ?? "").trim();
    if (!envId) return errorResp(400, "invalid_request", "environment_id is required");
    return createEnvBuildInner(c, envId, req);
  });

  const listEnvBuildsInner = async (c, envFilter) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const qp = new URL(c.req.url).searchParams;
    const targetEnv = envFilter || qp.get("environment_id");
    const statusFilter = qp.get("status");
    const backendFilter = qp.get("backend");
    const keyFilter = qp.get("top_layer_key");
    const inc = (qp.get("include_archived") || "").toLowerCase();
    const includeArchived = inc === "true" || inc === "1";
    const bonds = await storage.listBonds(principal.workspaceId);
    const data = bonds
      .map(bondToEnvBuild)
      .filter(Boolean)
      .filter((b) => !targetEnv || b.environment_id === targetEnv)
      .filter((b) => includeArchived || b.status !== "archived")
      .filter((b) => !statusFilter || b.status === statusFilter)
      .filter((b) => !backendFilter || b.backend === backendFilter)
      .filter((b) => !keyFilter || b.top_layer_key === keyFilter)
      .map((b) => formatEnvBuildJson(b));
    return jsonResp({ data, next_page: null });
  };
  app.get("/v1/environments/:envId/builds", (c) => listEnvBuildsInner(c, c.req.param("envId")));
  app.get("/v1/environment_builds", (c) => listEnvBuildsInner(c, null));

  app.get("/v1/environments/:envId/builds/:buildId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("buildId"));
    const rec = bondToEnvBuild(b);
    if (!rec || rec.environment_id !== c.req.param("envId")) {
      return errorResp(404, "not_found", "environment_build not found");
    }
    return jsonResp(formatEnvBuildJson(rec));
  });

  app.get("/v1/environment_builds/:buildId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("buildId"));
    const rec = bondToEnvBuild(b);
    if (!rec) return errorResp(404, "not_found", "environment_build not found");
    return jsonResp(formatEnvBuildJson(rec));
  });

  app.get("/v1/environment_builds/:buildId/dockerfile", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("buildId"));
    const rec = bondToEnvBuild(b);
    if (!rec) return errorResp(404, "not_found", "environment_build not found");
    const { parsed } = dispatchWasm({
      op: "render_env_dockerfile",
      plan: {
        strategy: rec.strategy,
        sandbox_native_available: rec.backend === "sandbox_native",
        buildkit_available: rec.backend === "build_kit",
        effective_backend: rec.backend,
        skip_layer_cache: Boolean(rec.skip_layer_cache),
        layers: rec.layers || [],
        top_layer_key: rec.top_layer_key,
      },
    });
    if (!parsed.ok) return errorResp(400, "invalid_layer_plan", parsed.error || "dockerfile render failed");
    return new Response(parsed.result.dockerfile, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8", ...CORS_HEADERS },
    });
  });

  const transitionEnvBuildHandler = (forcedStatus = null) => async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("buildId"));
    let rec = bondToEnvBuild(b);
    if (!rec) return errorResp(404, "not_found", "environment_build not found");
    const req = await c.req.json().catch(() => ({}));
    const now = Date.now();
    if (req?.metadata !== undefined) {
      rec = { ...rec, metadata: req.metadata, updated_at_ms: now };
    }
    const nextStatus =
      forcedStatus ||
      req?.status ||
      (c.req.path.endsWith("/complete")
        ? req?.error_message
          ? "failed"
          : "ready"
        : null);
    if (nextStatus) {
      const { parsed: tr } = dispatchWasm({
        op: "transition_env_build",
        build: rec,
        next_status: String(nextStatus),
        artifact_ref: req?.artifact_ref ?? null,
        secrets_scrubbed: req?.secrets_scrubbed ?? null,
        error_message: req?.error_message ?? null,
        now_ms: now,
      });
      if (!tr.ok) {
        return errorResp(400, "invalid_build_transition", tr.error || "invalid build transition");
      }
      rec = tr.result;
    }
    await storage.upsertBond(envBuildToBond(rec));
    return jsonResp(formatEnvBuildJson(rec));
  };
  app.post("/v1/environment_builds/:buildId", transitionEnvBuildHandler(null));
  app.patch("/v1/environment_builds/:buildId", transitionEnvBuildHandler(null));
  app.post("/v1/environment_builds/:buildId/complete", transitionEnvBuildHandler(null));
  app.post("/v1/environment_builds/:buildId/invalidate", transitionEnvBuildHandler("gone"));
  app.post("/v1/environment_builds/:buildId/archive", transitionEnvBuildHandler("archived"));

  app.delete("/v1/environment_builds/:buildId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const buildId = c.req.param("buildId");
    const b = await storage.getBond(principal.workspaceId, buildId);
    if (!bondToEnvBuild(b)) return errorResp(404, "not_found", "environment_build not found");
    await storage.deleteBond(principal.workspaceId, buildId);
    return jsonResp({ id: buildId, type: "environment_build_deleted", deleted: true });
  });

  // Open-Source White-Box Governance (`/v1/governance/quota`, `/v1/governance/pricing`)
  const WORKSPACE_QUOTA_BOND_KIND = "workspace_quota";
  const WORKSPACE_QUOTA_BOND_ID = "quota_policy";
  const WHITEBOX_PRICING_BOND_KIND = "whitebox_pricing";
  const WHITEBOX_PRICING_BOND_ID = "pricing_table";

  const loadWorkspaceQuota = async (storage, workspaceId) => {
    const b = await storage.getBond(workspaceId, WORKSPACE_QUOTA_BOND_ID);
    return b && b.kind === WORKSPACE_QUOTA_BOND_KIND && b.config ? b.config : {};
  };

  const loadWorkspacePricing = async (storage, workspaceId) => {
    const b = await storage.getBond(workspaceId, WHITEBOX_PRICING_BOND_ID);
    return b && b.kind === WHITEBOX_PRICING_BOND_KIND && b.config ? b.config : { overrides: {} };
  };

  const summarizeWorkspaceUsage = async (storage, workspaceId) => {
    const [usage, sessions] = await Promise.all([
      storage.listUsageEvents(workspaceId, null),
      storage.listSessions(workspaceId),
    ]);
    const activeSessions = sessions.filter((s) => s.status !== "archived").length;
    let inputTokens = 0;
    let outputTokens = 0;
    let spentCost = 0;
    for (const u of usage) {
      inputTokens += Number(u.input_tokens || 0);
      outputTokens += Number(u.output_tokens || 0);
      spentCost += Number(u.cost_picodollars || 0);
    }
    return {
      events_count: usage.length,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
      spent_cost_picodollars: spentCost,
      active_sessions: activeSessions,
    };
  };

  const evaluateCloudAdmission = async (storage, workspaceId, sessionId, action) => {
    const policy = await loadWorkspaceQuota(storage, workspaceId);
    if (
      policy.max_cost_picodollars != null ||
      policy.max_total_tokens != null ||
      policy.max_active_sessions != null
    ) {
      const usage = await summarizeWorkspaceUsage(storage, workspaceId);
      const { parsed } = dispatchWasm({
        op: "evaluate_workspace_quota",
        policy,
        spent_cost_picodollars: usage.spent_cost_picodollars,
        spent_total_tokens: usage.total_tokens,
        active_sessions: action === "create_session" ? usage.active_sessions : 0,
        projected_additional_cost_picodollars: 0,
      });
      if (parsed.ok && parsed.result?.decision === "deny") {
        return parsed.result;
      }
    }
    const webhookUrl = String(env?.OPENMA_ADMISSION_WEBHOOK_URL || "").trim();
    if (webhookUrl) {
      const failClosed = !["0", "false", "no"].includes(
        String(env?.OPENMA_ADMISSION_FAIL_CLOSED ?? "true").toLowerCase(),
      );
      try {
        const headers = { "content-type": "application/json" };
        if (env?.OPENMA_ADMISSION_WEBHOOK_SECRET) {
          headers["x-openma-admission-secret"] = String(env.OPENMA_ADMISSION_WEBHOOK_SECRET);
        }
        const resp = await fetch(webhookUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            workspace_id: workspaceId,
            session_id: sessionId,
            action,
            projected_cost_picodollars: 0,
          }),
        });
        const body = await resp.json().catch(() => null);
        if (!resp.ok) {
          return (
            body?.decision === "deny"
              ? body
              : {
                  decision: "deny",
                  code: resp.status === 402 ? "budget_reached" : "admission_denied",
                  reason: `external admission webhook rejected request (HTTP ${resp.status})`,
                }
          );
        }
        if (body?.decision === "deny") return body;
      } catch (err) {
        if (failClosed) {
          return {
            decision: "deny",
            code: "admission_unavailable",
            reason: `external admission webhook unreachable: ${String(err?.message || err)}`,
            retry_after_ms: 1000,
          };
        }
      }
    }
    return { decision: "allow" };
  };

  app.get("/v1/governance/quota", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const policy = await loadWorkspaceQuota(storage, principal.workspaceId);
    const usage = await summarizeWorkspaceUsage(storage, principal.workspaceId);
    const { parsed } = dispatchWasm({
      op: "evaluate_workspace_quota",
      policy,
      spent_cost_picodollars: usage.spent_cost_picodollars,
      spent_total_tokens: usage.total_tokens,
      active_sessions: usage.active_sessions,
      projected_additional_cost_picodollars: 0,
    });
    return jsonResp({
      workspace_id: principal.workspaceId,
      policy,
      usage,
      admission: parsed.ok ? parsed.result : { decision: "allow" },
    });
  });

  const setQuotaHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const policy = await c.req.json().catch(() => ({}));
    const now = Date.now();
    await storage.upsertBond({
      workspace_id: principal.workspaceId,
      bond_id: WORKSPACE_QUOTA_BOND_ID,
      kind: WORKSPACE_QUOTA_BOND_KIND,
      endpoint: "local://quota",
      config: policy,
      status: "active",
      created_at_ms: now,
      updated_at_ms: now,
    });
    const usage = await summarizeWorkspaceUsage(storage, principal.workspaceId);
    const { parsed } = dispatchWasm({
      op: "evaluate_workspace_quota",
      policy,
      spent_cost_picodollars: usage.spent_cost_picodollars,
      spent_total_tokens: usage.total_tokens,
      active_sessions: usage.active_sessions,
      projected_additional_cost_picodollars: 0,
    });
    return jsonResp({
      workspace_id: principal.workspaceId,
      policy,
      usage,
      admission: parsed.ok ? parsed.result : { decision: "allow" },
    });
  };
  app.post("/v1/governance/quota", setQuotaHandler);
  app.put("/v1/governance/quota", setQuotaHandler);

  app.get("/v1/governance/pricing", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const table = await loadWorkspacePricing(storage, principal.workspaceId);
    return jsonResp({
      workspace_id: principal.workspaceId,
      unit: "picodollars_per_token",
      picodollars_per_dollar: 1_000_000_000_000,
      overrides: table.overrides || {},
    });
  });

  const setPricingHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const body = await c.req.json().catch(() => ({}));
    const table = { overrides: body?.overrides && typeof body.overrides === "object" ? body.overrides : {} };
    const now = Date.now();
    await storage.upsertBond({
      workspace_id: principal.workspaceId,
      bond_id: WHITEBOX_PRICING_BOND_ID,
      kind: WHITEBOX_PRICING_BOND_KIND,
      endpoint: "local://pricing",
      config: table,
      status: "active",
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp({
      workspace_id: principal.workspaceId,
      unit: "picodollars_per_token",
      overrides: table.overrides,
    });
  };
  app.post("/v1/governance/pricing", setPricingHandler);
  app.put("/v1/governance/pricing", setPricingHandler);

  // Official CMA `workflow_runs` (Open Issue #400, `INV-S20`, `INV-L18`)
  const WORKFLOW_RUN_BOND_KIND = "workflow_run";
  const formatWorkflowRunJson = (rec) => ({
    ...rec,
    created_at: new Date(rec.created_at_ms).toISOString(),
    updated_at: new Date(rec.updated_at_ms).toISOString(),
    completed_at: rec.completed_at_ms != null ? new Date(rec.completed_at_ms).toISOString() : null,
    cancelled_at: rec.cancelled_at_ms != null ? new Date(rec.cancelled_at_ms).toISOString() : null,
  });
  const bondToWorkflowRun = (b) =>
    b && b.kind === WORKFLOW_RUN_BOND_KIND && b.config ? b.config : null;
  const workflowRunToBond = (rec) => ({
    workspace_id: rec.workspace_id,
    bond_id: rec.id,
    kind: WORKFLOW_RUN_BOND_KIND,
    endpoint: rec.workflow_id,
    config: rec,
    status: rec.status,
    created_at_ms: rec.created_at_ms,
    updated_at_ms: rec.updated_at_ms,
  });

  const maybeWakeBoundSession = async (c, storage, rec) => {
    if (!rec.result_unread || Number(rec.wakes_emitted || 0) >= 1 || !rec.session_id) {
      return rec;
    }
    const threadId = rec.thread_id || "main";
    const hotStore = storage.forSession(rec.workspace_id, rec.session_id);
    const now = Date.now();
    await hotStore.ensureThread(threadId, now);
    const wakeEvId = nextId("sevt");
    const wakeRes = await hotStore.appendUserEvents(
      threadId,
      [
        {
          event_id: wakeEvId,
          event_type: "user.workflow_run_result",
          dedupe_key: `wfr_result:${rec.id}`,
          payload: {
            workflow_run_id: rec.id,
            workflow_id: rec.workflow_id,
            status: rec.status,
            output: rec.output ?? null,
            error: rec.error ?? null,
          },
          is_user_input: true,
          created_at_ms: now,
        },
      ],
      now,
      "workflow_run_result",
    );
    const recordedId = wakeRes?.events?.[0]?.event_id || wakeEvId;
    const { parsed } = dispatchWasm({
      op: "transition_workflow_run",
      run: rec,
      transition: { action: "mark_result_delivered", wake_event_id: recordedId },
      now_ms: now,
    });
    const nextRec = parsed.ok ? parsed.result : rec;
    if (afterUserEventsAppend) {
      await afterUserEventsAppend({
        c,
        url: new URL(c.req.url),
        workspaceId: rec.workspace_id,
        sessionId: rec.session_id,
        threadId,
        hotStore,
        appendResult: wakeRes,
      }).catch(() => {});
    }
    return nextRec;
  };

  const createWorkflowRunInner = async (c, sessionOverride) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const wfId = String(req?.workflow_id ?? "").trim();
    if (!wfId) return errorResp(400, "invalid_request", "workflow_id cannot be empty");
    const sessionId = sessionOverride || (req?.session_id ? String(req.session_id).trim() : null) || null;
    if (sessionId && !(await storage.sessionExists(principal.workspaceId, sessionId))) {
      return errorResp(404, "not_found", "session not found");
    }
    const now = Date.now();
    let rec = {
      id: req?.run_id || nextId("wfr"),
      type: "workflow_run",
      workspace_id: principal.workspaceId,
      workflow_id: wfId,
      session_id: sessionId,
      thread_id: sessionId ? String(req?.thread_id || "main").trim() || "main" : null,
      status: "queued",
      dispatched: false,
      result_unread: false,
      wakes_emitted: 0,
      wake_event_id: null,
      input: req?.input ?? {},
      output: null,
      error: null,
      metadata: req?.metadata && typeof req.metadata === "object" ? req.metadata : {},
      created_at_ms: now,
      updated_at_ms: now,
      completed_at_ms: null,
      cancelled_at_ms: null,
    };
    if (req?.start_immediately) {
      const { parsed } = dispatchWasm({
        op: "transition_workflow_run",
        run: rec,
        transition: { action: "start" },
        now_ms: now,
      });
      if (!parsed.ok) return errorResp(400, "invalid_transition", parsed.error || "invalid start");
      rec = parsed.result;
    }
    await storage.upsertBond(workflowRunToBond(rec));
    return jsonResp(formatWorkflowRunJson(rec), 201);
  };
  app.post("/v1/workflow_runs", (c) => createWorkflowRunInner(c, null));
  app.post("/v1/sessions/:sessionId/workflow_runs", (c) =>
    createWorkflowRunInner(c, c.req.param("sessionId")),
  );

  const listWorkflowRunsInner = async (c, sessionOverride) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const qp = new URL(c.req.url).searchParams;
    const sessFilter = sessionOverride || qp.get("session_id");
    const wfFilter = qp.get("workflow_id");
    const stFilter = qp.get("status");
    const unreadOnly = ["true", "1"].includes((qp.get("unread_only") || "").toLowerCase());
    const bonds = await storage.listBonds(principal.workspaceId);
    const data = bonds
      .map(bondToWorkflowRun)
      .filter(Boolean)
      .filter((r) => !sessFilter || r.session_id === sessFilter)
      .filter((r) => !wfFilter || r.workflow_id === wfFilter)
      .filter((r) => !stFilter || r.status === stFilter)
      .filter((r) => !unreadOnly || r.result_unread)
      .map(formatWorkflowRunJson);
    return jsonResp({ data, next_page: null });
  };
  app.get("/v1/workflow_runs", (c) => listWorkflowRunsInner(c, null));
  app.get("/v1/sessions/:sessionId/workflow_runs", (c) =>
    listWorkflowRunsInner(c, c.req.param("sessionId")),
  );

  app.get("/v1/workflow_runs/:runId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToWorkflowRun(await storage.getBond(principal.workspaceId, c.req.param("runId")));
    if (!rec) return errorResp(404, "not_found", "workflow_run not found");
    return jsonResp(formatWorkflowRunJson(rec));
  });

  app.post("/v1/workflow_runs/:runId/complete", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    let rec = bondToWorkflowRun(await storage.getBond(principal.workspaceId, c.req.param("runId")));
    if (!rec) return errorResp(404, "not_found", "workflow_run not found");
    const req = await c.req.json().catch(() => ({}));
    const isFail =
      String(req?.status || "").toLowerCase() === "failed" ||
      (req?.error !== undefined && req?.error !== null);
    const transition = isFail
      ? { action: "fail", error: String(req?.error || "workflow_failed") }
      : { action: "complete", output: req?.output ?? {} };
    const { parsed } = dispatchWasm({
      op: "transition_workflow_run",
      run: rec,
      transition,
      now_ms: Date.now(),
    });
    if (!parsed.ok) return errorResp(409, "invalid_transition", parsed.error || "invalid transition");
    rec = await maybeWakeBoundSession(c, storage, parsed.result);
    await storage.upsertBond(workflowRunToBond(rec));
    return jsonResp(formatWorkflowRunJson(rec));
  });

  app.post("/v1/workflow_runs/:runId/cancel", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    let rec = bondToWorkflowRun(await storage.getBond(principal.workspaceId, c.req.param("runId")));
    if (!rec) return errorResp(404, "not_found", "workflow_run not found");
    const { parsed } = dispatchWasm({
      op: "transition_workflow_run",
      run: rec,
      transition: { action: "cancel" },
      now_ms: Date.now(),
    });
    if (!parsed.ok) return errorResp(409, "invalid_transition", parsed.error || "invalid transition");
    rec = await maybeWakeBoundSession(c, storage, parsed.result);
    await storage.upsertBond(workflowRunToBond(rec));
    return jsonResp(formatWorkflowRunJson(rec));
  });

  app.post("/v1/workflow_runs/:runId/ack", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    let rec = bondToWorkflowRun(await storage.getBond(principal.workspaceId, c.req.param("runId")));
    if (!rec) return errorResp(404, "not_found", "workflow_run not found");
    if (rec.session_id) {
      rec = await maybeWakeBoundSession(c, storage, rec);
    } else {
      const { parsed } = dispatchWasm({
        op: "transition_workflow_run",
        run: rec,
        transition: { action: "mark_result_delivered", wake_event_id: null },
        now_ms: Date.now(),
      });
      if (!parsed.ok) return errorResp(409, "invalid_transition", parsed.error || "invalid ack");
      rec = parsed.result;
    }
    await storage.upsertBond(workflowRunToBond(rec));
    return jsonResp(formatWorkflowRunJson(rec));
  });

  app.delete("/v1/workflow_runs/:runId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const runId = c.req.param("runId");
    if (!bondToWorkflowRun(await storage.getBond(principal.workspaceId, runId))) {
      return errorResp(404, "not_found", "workflow_run not found");
    }
    await storage.deleteBond(principal.workspaceId, runId);
    return jsonResp({ id: runId, type: "workflow_run_deleted", deleted: true });
  });

  // 3f. Reverse Tunnels & mTLS CA Certificates (`/v1/tunnels/*`, `INV-S30`, `INV-L30`, `INV-SEC6`)
  const TUNNEL_BOND_KIND = "tunnel";
  const PEM_BEGIN = "-----BEGIN CERTIFICATE-----";
  const PEM_END = "-----END CERTIFICATE-----";
  const tunnelRootSecret = () =>
    String(
      env.OPENMA_TUNNEL_SECRET ||
        env.OPENMA_VAULT_MASTER_KEY ||
        globalThis.process?.env?.OPENMA_TUNNEL_SECRET ||
        globalThis.process?.env?.OPENMA_VAULT_MASTER_KEY ||
        "openma-v2-local-dev-tunnel-secret",
    );
  const tunnelDomainSuffix = () =>
    String(
      env.OPENMA_TUNNEL_DOMAIN_SUFFIX ||
        globalThis.process?.env?.OPENMA_TUNNEL_DOMAIN_SUFFIX ||
        "tunnels.openma.local",
    )
      .trim()
      .replace(/^\.+|\.+$/gu, "");

  const b64UrlBytes = (bytes) => {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  };
  const hexBytes = (bytes) =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

  const deriveTunnelToken = async (workspaceId, tunnelId, tokenId) => {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(tunnelRootSecret()),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign(
      "HMAC",
      key,
      enc.encode(`${workspaceId}\u0000${tunnelId}\u0000${tokenId}`),
    );
    return `tnl_tok_${b64UrlBytes(new Uint8Array(sig))}`;
  };

  const constantTimeEqStr = (a, b) => {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  };

  const validateTunnelCaPem = async (pem) => {
    if (typeof pem !== "string" || /-----BEGIN [^-]*PRIVATE KEY-----/u.test(pem)) {
      return {
        ok: false,
        kind: "PrivateKeyPem",
        message: "CA certificate must contain one public certificate and no private key",
      };
    }
    if (
      pem.length === 0 ||
      pem.length > 8192 ||
      pem.split(PEM_BEGIN).length - 1 !== 1 ||
      pem.split(PEM_END).length - 1 !== 1
    ) {
      return {
        ok: false,
        kind: "InvalidDer",
        message: "CA certificate must contain exactly one public CERTIFICATE PEM block",
      };
    }
    const begin = pem.indexOf(PEM_BEGIN) + PEM_BEGIN.length;
    const end = pem.indexOf(PEM_END, begin);
    if (end < 0) {
      return { ok: false, kind: "InvalidDer", message: "CA certificate PEM markers out of order" };
    }
    const b64 = pem.slice(begin, end).replace(/\s+/gu, "");
    let der;
    try {
      const bin = atob(b64);
      der = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    } catch {
      return { ok: false, kind: "InvalidDer", message: "CA certificate PEM is not valid base64" };
    }
    if (der.length < 2 || der[0] !== 0x30) {
      return { ok: false, kind: "InvalidDer", message: "CA certificate DER must start with 0x30" };
    }
    const digest = await crypto.subtle.digest("SHA-256", der);
    return { ok: true, fingerprint: hexBytes(new Uint8Array(digest)), expires_at: null };
  };

  const bondToTunnel = (b) => {
    if (!b || b.kind !== TUNNEL_BOND_KIND || !b.config || typeof b.config !== "object") return null;
    return b.config;
  };
  const tunnelToBond = (rec) => ({
    workspace_id: rec.workspace_id,
    bond_id: rec.id,
    kind: TUNNEL_BOND_KIND,
    endpoint: rec.domain,
    config: rec,
    status: rec.archived_at_ms != null ? "archived" : "active",
    created_at_ms: rec.created_at_ms,
    updated_at_ms: rec.updated_at_ms,
  });
  const formatTunnelJson = (rec) => ({
    id: rec.id,
    type: "tunnel",
    display_name: rec.display_name ?? null,
    domain: rec.domain,
    token_generation: rec.token_generation ?? 1,
    created_at: new Date(rec.created_at_ms).toISOString(),
    archived_at: rec.archived_at_ms != null ? new Date(rec.archived_at_ms).toISOString() : null,
  });
  const formatTunnelCertJson = (cert) => ({
    id: cert.id,
    type: "tunnel_certificate",
    tunnel_id: cert.tunnel_id,
    fingerprint: cert.fingerprint,
    expires_at: cert.expires_at ?? null,
    created_at: new Date(cert.created_at_ms).toISOString(),
    archived_at: cert.archived_at_ms != null ? new Date(cert.archived_at_ms).toISOString() : null,
  });
  const verifyTunnelRecordIlvm = (rec) => {
    const archived = rec.archived_at_ms != null;
    const certs = Array.isArray(rec.certificates) ? rec.certificates : [];
    const viol = checkTunnelLifecycleInvariants({
      phase: archived ? "Archived" : "Active",
      token_state: archived ? "Revoked" : "ActiveToken",
      token_generation: rec.token_generation ?? 1,
      archived_rank: archived ? 1 : 0,
      certs_registered: certs.length,
      certs_archived: certs.filter((x) => x.archived_at_ms != null).length,
      domain: rec.domain || null,
      plaintext_token_persisted: false,
      private_key_accepted: false,
      ambiguous_op: false,
    });
    if (viol) throw new Error(`ILVM TunnelLifecycle violation (${viol.id}): ${viol.message}`);
  };
  const tunnelMachineFromRecord = (rec) => {
    const archived = rec.archived_at_ms != null;
    const certs = Array.isArray(rec.certificates) ? rec.certificates : [];
    return {
      state: {
        phase: archived ? "Archived" : "Active",
        token_state: archived ? "Revoked" : "ActiveToken",
        token_generation: Math.max(1, Math.min(2, Number(rec.token_generation ?? 1))),
        archived_rank: archived ? 1 : 0,
        certs_registered: certs.length > 0 ? 1 : 0,
        certs_archived: 0,
        domain: rec.domain,
        plaintext_token_persisted: false,
        private_key_accepted: false,
        ambiguous_op: false,
      },
      activeFrame: null,
    };
  };
  const driveTunnelFlow = (machine, input, outcome) => {
    const r1 = tryStepTunnel(machine, input);
    if (!r1.ok) return { ok: false, error: r1.message };
    if (r1.effects.length > 0 && r1.machine.activeFrame !== null) {
      const r2 = tryStepTunnel(r1.machine, { kind: "Resume", outcome });
      if (!r2.ok) return { ok: false, error: r2.message };
      const viol = checkTunnelLifecycleInvariants(r2.machine.state);
      if (viol) return { ok: false, error: `${viol.id}: ${viol.message}` };
      return r2.finished || { ok: true };
    }
    const viol = checkTunnelLifecycleInvariants(r1.machine.state);
    if (viol) return { ok: false, error: `${viol.id}: ${viol.message}` };
    return r1.finished || { ok: true };
  };

  app.post("/v1/tunnels", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    let displayName = null;
    if (req?.display_name !== undefined && req?.display_name !== null) {
      const s = String(req.display_name);
      if (s.length < 1 || s.length > 255 || /[\u0000-\u001f\u007f]/u.test(s)) {
        return errorResp(400, "invalid_request", "display_name must be 1..255 non-control chars");
      }
      displayName = s;
    }
    const tunnelId =
      typeof req?.tunnel_id === "string" && req.tunnel_id.trim()
        ? req.tunnel_id.trim()
        : nextId("tnl");
    const suffix = tunnelDomainSuffix();
    if (!suffix) return errorResp(500, "tunnel_config_error", "empty tunnel domain suffix");
    const domain = `${tunnelId}.${suffix}`;
    const now = Date.now();
    const rec = {
      id: tunnelId,
      workspace_id: principal.workspaceId,
      display_name: displayName,
      domain,
      connector_token_id: nextId("ttok"),
      token_generation: 1,
      certificates: [],
      created_at_ms: now,
      updated_at_ms: now,
      archived_at_ms: null,
    };
    const m = initialTunnelMachine();
    const fin = driveTunnelFlow(
      m,
      { kind: "StartProvision" },
      { kind: "ProvisionEndpointOk", value: domain },
    );
    if (!fin?.ok) return errorResp(500, "tunnel_provision_failed", fin?.error || "provision failed");
    verifyTunnelRecordIlvm(rec);
    await storage.upsertBond(tunnelToBond(rec));
    return jsonResp(formatTunnelJson(rec), 201);
  });

  app.get("/v1/tunnels", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const qp = new URL(c.req.url).searchParams;
    const includeArchived = ["true", "1"].includes((qp.get("include_archived") || "").toLowerCase());
    const limit = Math.max(1, Math.min(100, Number(qp.get("limit") || 20) || 20));
    const offset = qp.get("page") ? Number.parseInt(qp.get("page"), 10) : 0;
    if (!Number.isFinite(offset) || offset < 0) {
      return errorResp(400, "invalid_request", "invalid page cursor");
    }
    const bonds = await storage.listBonds(principal.workspaceId);
    const tunnels = bonds
      .map(bondToTunnel)
      .filter(Boolean)
      .filter((t) => includeArchived || t.archived_at_ms == null)
      .sort((a, b) => (b.created_at_ms - a.created_at_ms) || b.id.localeCompare(a.id));
    const slice = tunnels.slice(offset, offset + limit);
    return jsonResp({
      data: slice.map(formatTunnelJson),
      next_page: offset + slice.length < tunnels.length ? String(offset + slice.length) : null,
    });
  });

  app.get("/v1/tunnels/:tunnelId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToTunnel(await storage.getBond(principal.workspaceId, c.req.param("tunnelId")));
    if (!rec) return errorResp(404, "not_found", `Tunnel ${c.req.param("tunnelId")} was not found`);
    return jsonResp(formatTunnelJson(rec));
  });

  app.post("/v1/tunnels/:tunnelId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToTunnel(await storage.getBond(principal.workspaceId, c.req.param("tunnelId")));
    if (!rec) return errorResp(404, "not_found", `Tunnel ${c.req.param("tunnelId")} was not found`);
    if (rec.archived_at_ms != null) return jsonResp(formatTunnelJson(rec));
    const m = tunnelMachineFromRecord(rec);
    const fin = driveTunnelFlow(
      m,
      { kind: "StartArchiveTunnel" },
      { kind: "ArchiveTunnelRecordOk", value: true },
    );
    if (!fin?.ok) return errorResp(409, "tunnel_archive_failed", fin?.error || "archive failed");
    const now = Date.now();
    const updated = { ...rec, archived_at_ms: now, updated_at_ms: now };
    verifyTunnelRecordIlvm(updated);
    await storage.upsertBond(tunnelToBond(updated));
    return jsonResp(formatTunnelJson(updated));
  });

  app.post("/v1/tunnels/:tunnelId/reveal_token", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToTunnel(await storage.getBond(principal.workspaceId, c.req.param("tunnelId")));
    if (!rec) return errorResp(404, "not_found", `Tunnel ${c.req.param("tunnelId")} was not found`);
    if (rec.archived_at_ms != null) {
      return errorResp(409, "tunnel_archived", `Tunnel ${rec.id} is archived`);
    }
    const token = await deriveTunnelToken(rec.workspace_id, rec.id, rec.connector_token_id);
    const m = tunnelMachineFromRecord(rec);
    const fin = driveTunnelFlow(
      m,
      { kind: "StartRevealToken" },
      { kind: "DeriveConnectorTokenOk", value: token },
    );
    if (!fin?.ok) return errorResp(409, "token_reveal_failed", fin?.error || "reveal failed");
    return jsonResp({
      id: rec.connector_token_id,
      type: "tunnel_token",
      tunnel_token: token,
      token_generation: rec.token_generation ?? 1,
    });
  });

  app.post("/v1/tunnels/:tunnelId/rotate_token", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToTunnel(await storage.getBond(principal.workspaceId, c.req.param("tunnelId")));
    if (!rec) return errorResp(404, "not_found", `Tunnel ${c.req.param("tunnelId")} was not found`);
    if (rec.archived_at_ms != null) {
      return errorResp(409, "tunnel_archived", `Tunnel ${rec.id} is archived`);
    }
    const m = tunnelMachineFromRecord(rec);
    const fin = driveTunnelFlow(
      m,
      { kind: "StartRotateToken" },
      { kind: "PersistTokenRotationOk", value: true },
    );
    if (!fin?.ok) return errorResp(409, "token_rotate_failed", fin?.error || "rotate failed");
    const nextTokenId = nextId("ttok");
    const nextGen = Number(rec.token_generation ?? 1) + 1;
    const token = await deriveTunnelToken(rec.workspace_id, rec.id, nextTokenId);
    const updated = {
      ...rec,
      connector_token_id: nextTokenId,
      token_generation: nextGen,
      updated_at_ms: Date.now(),
    };
    verifyTunnelRecordIlvm(updated);
    await storage.upsertBond(tunnelToBond(updated));
    return jsonResp({
      id: nextTokenId,
      type: "tunnel_token",
      tunnel_token: token,
      token_generation: nextGen,
    });
  });

  app.post("/v1/tunnels/:tunnelId/verify_token", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToTunnel(await storage.getBond(principal.workspaceId, c.req.param("tunnelId")));
    if (!rec) return errorResp(404, "not_found", `Tunnel ${c.req.param("tunnelId")} was not found`);
    const req = await c.req.json().catch(() => ({}));
    const presented = typeof req?.tunnel_token === "string" ? req.tunnel_token : "";
    let valid = false;
    if (rec.archived_at_ms == null && presented.length > 0) {
      const expected = await deriveTunnelToken(rec.workspace_id, rec.id, rec.connector_token_id);
      valid = constantTimeEqStr(expected, presented);
    }
    return jsonResp({
      valid,
      tunnel_id: rec.id,
      domain: rec.domain,
      archived: rec.archived_at_ms != null,
      token_generation: rec.token_generation ?? 1,
    });
  });

  app.post("/v1/tunnels/:tunnelId/certificates", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToTunnel(await storage.getBond(principal.workspaceId, c.req.param("tunnelId")));
    if (!rec) return errorResp(404, "not_found", `Tunnel ${c.req.param("tunnelId")} was not found`);
    if (rec.archived_at_ms != null) {
      return errorResp(409, "tunnel_archived", `Tunnel ${rec.id} is archived`);
    }
    const req = await c.req.json().catch(() => ({}));
    const check = await validateTunnelCaPem(req?.ca_certificate_pem);
    const m = tunnelMachineFromRecord(rec);
    if (!check.ok) {
      driveTunnelFlow(
        m,
        { kind: "StartRegisterCertificate", cert_kind: check.kind },
        { kind: "Rejected" },
      );
      return errorResp(400, "invalid_request", check.message);
    }
    const fin = driveTunnelFlow(
      m,
      { kind: "StartRegisterCertificate", cert_kind: "ValidPublicCert" },
      { kind: "RegisterCaCertOk", value: true },
    );
    if (!fin?.ok) return errorResp(409, "cert_register_failed", fin?.error || "register failed");
    const now = Date.now();
    const cert = {
      id: nextId("tcert"),
      tunnel_id: rec.id,
      fingerprint: check.fingerprint,
      expires_at: check.expires_at,
      created_at_ms: now,
      archived_at_ms: null,
    };
    const updated = {
      ...rec,
      certificates: [...(Array.isArray(rec.certificates) ? rec.certificates : []), cert],
      updated_at_ms: now,
    };
    verifyTunnelRecordIlvm(updated);
    await storage.upsertBond(tunnelToBond(updated));
    return jsonResp(formatTunnelCertJson(cert), 201);
  });

  app.get("/v1/tunnels/:tunnelId/certificates", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToTunnel(await storage.getBond(principal.workspaceId, c.req.param("tunnelId")));
    if (!rec) return errorResp(404, "not_found", `Tunnel ${c.req.param("tunnelId")} was not found`);
    const qp = new URL(c.req.url).searchParams;
    const includeArchived = ["true", "1"].includes((qp.get("include_archived") || "").toLowerCase());
    const certs = (Array.isArray(rec.certificates) ? rec.certificates : [])
      .filter((x) => includeArchived || x.archived_at_ms == null)
      .sort((a, b) => (b.created_at_ms - a.created_at_ms) || b.id.localeCompare(a.id));
    return jsonResp({ data: certs.map(formatTunnelCertJson), next_page: null });
  });

  app.get("/v1/tunnels/:tunnelId/certificates/:certificateId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToTunnel(await storage.getBond(principal.workspaceId, c.req.param("tunnelId")));
    if (!rec) return errorResp(404, "not_found", `Tunnel ${c.req.param("tunnelId")} was not found`);
    const cert = (rec.certificates || []).find((x) => x.id === c.req.param("certificateId"));
    if (!cert) return errorResp(404, "not_found", "Tunnel certificate not found");
    return jsonResp(formatTunnelCertJson(cert));
  });

  app.post("/v1/tunnels/:tunnelId/certificates/:certificateId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToTunnel(await storage.getBond(principal.workspaceId, c.req.param("tunnelId")));
    if (!rec) return errorResp(404, "not_found", `Tunnel ${c.req.param("tunnelId")} was not found`);
    const certs = Array.isArray(rec.certificates) ? [...rec.certificates] : [];
    const idx = certs.findIndex((x) => x.id === c.req.param("certificateId"));
    if (idx < 0) return errorResp(404, "not_found", "Tunnel certificate not found");
    if (certs[idx].archived_at_ms != null) return jsonResp(formatTunnelCertJson(certs[idx]));
    if (rec.archived_at_ms != null) {
      return errorResp(409, "tunnel_archived", `Tunnel ${rec.id} is archived`);
    }
    const m = tunnelMachineFromRecord(rec);
    const fin = driveTunnelFlow(
      m,
      { kind: "StartArchiveCertificate" },
      { kind: "ArchiveCaCertOk", value: true },
    );
    if (!fin?.ok) return errorResp(409, "cert_archive_failed", fin?.error || "archive failed");
    const now = Date.now();
    certs[idx] = { ...certs[idx], archived_at_ms: now };
    const updated = { ...rec, certificates: certs, updated_at_ms: now };
    verifyTunnelRecordIlvm(updated);
    await storage.upsertBond(tunnelToBond(updated));
    return jsonResp(formatTunnelCertJson(certs[idx]));
  });

  // 3g. OpenMatter Proactive Autonomous Deployments & Runs (`/v1/deployments*`, `/v1/bonds/matter/deployments*`, `INV-S31`, `INV-L31`)
  const MATTER_DEP_BOND_KIND = "matter_deployment";
  const MATTER_DEP_RUN_BOND_KIND = "matter_deployment_run";

  const bondToMatterDep = (b) =>
    b && b.kind === MATTER_DEP_BOND_KIND && b.config && typeof b.config === "object"
      ? b.config
      : null;
  const bondToMatterDepRun = (b) =>
    b && b.kind === MATTER_DEP_RUN_BOND_KIND && b.config && typeof b.config === "object"
      ? b.config
      : null;
  const matterDepToBond = (rec) => ({
    workspace_id: rec.workspace_id,
    bond_id: rec.id,
    kind: MATTER_DEP_BOND_KIND,
    endpoint: rec.agent_id,
    config: rec,
    status: rec.archived_at_ms != null ? "archived" : rec.status,
    created_at_ms: rec.created_at_ms,
    updated_at_ms: rec.updated_at_ms,
  });
  const matterDepRunToBond = (run) => ({
    workspace_id: run.workspace_id,
    bond_id: run.id,
    kind: MATTER_DEP_RUN_BOND_KIND,
    endpoint: run.deployment_id,
    config: run,
    status: run.status,
    created_at_ms: run.created_at_ms,
    updated_at_ms: run.updated_at_ms,
  });
  const formatMatterDepJson = (rec) => ({
    id: rec.id,
    type: "deployment",
    bond: "openmatter",
    workspace_id: rec.workspace_id,
    revision: rec.revision ?? 1,
    name: rec.name,
    description: rec.description ?? null,
    agent: { id: rec.agent_id, type: "agent", version: rec.agent_version ?? 1 },
    environment_id: rec.environment_id,
    status: rec.status,
    paused_reason: rec.paused_reason ?? null,
    schedule: rec.schedule ?? null,
    channel_binding: rec.channel_binding ?? null,
    initial_events: rec.initial_events ?? [],
    resources: rec.resources ?? [],
    vault_ids: rec.vault_ids ?? [],
    budget: rec.budget ?? null,
    metadata: rec.metadata ?? {},
    next_run_at: rec.next_run_at_ms != null ? new Date(rec.next_run_at_ms).toISOString() : null,
    last_run_at: rec.last_run_at_ms != null ? new Date(rec.last_run_at_ms).toISOString() : null,
    created_at: new Date(rec.created_at_ms).toISOString(),
    updated_at: new Date(rec.updated_at_ms).toISOString(),
    archived_at: rec.archived_at_ms != null ? new Date(rec.archived_at_ms).toISOString() : null,
  });
  const formatMatterDepRunJson = (run) => ({
    id: run.id,
    type: "deployment_run",
    bond: "openmatter",
    deployment_id: run.deployment_id,
    deployment_revision: run.deployment_revision ?? 1,
    agent: { id: run.agent_id, type: "agent", version: run.agent_version ?? 1 },
    trigger_context: run.trigger_context,
    session_id: run.session_id ?? null,
    error: run.error ?? null,
    status: run.status,
    created_at: new Date(run.created_at_ms).toISOString(),
    updated_at: new Date(run.updated_at_ms).toISOString(),
  });
  const matterDepMachineFromRec = (rec) => {
    const archived = rec.archived_at_ms != null;
    const deployStatus = archived ? "Archived" : rec.status === "paused" ? "Paused" : "Active";
    const pauseReason =
      deployStatus === "Paused"
        ? rec.paused_reason?.type === "error"
          ? "FatalDependencyError"
          : "ManualPause"
        : "NoneReason";
    return {
      state: {
        deploy_status: deployStatus,
        pause_reason: pauseReason,
        run_phase: "Idle",
        trigger_kind: "Manual",
        deploy_revision: 1,
        archived_rank: archived ? 1 : 0,
        runs_admitted: 0,
        runs_launched: 0,
        runs_finalized: 0,
        launched_session: null,
        ambiguous_launch: false,
        fatal_dep_error: false,
      },
      activeFrame: null,
    };
  };
  const driveMatterDepStep = (machine, input, outcomes) => {
    let cur = tryStepMatterDeploy(machine, input);
    if (!cur.ok) return { ok: false, error: cur.message, machine };
    let idx = 0;
    while (cur.effects.length > 0 && cur.machine.activeFrame !== null) {
      const outcome = outcomes[idx] ?? { kind: "Rejected" };
      idx += 1;
      cur = tryStepMatterDeploy(cur.machine, { kind: "Resume", outcome });
      if (!cur.ok) return { ok: false, error: cur.message, machine: cur.machine };
    }
    const viol = checkMatterDeployInvariants(cur.machine.state);
    if (viol) return { ok: false, error: `${viol.id}: ${viol.message}`, machine: cur.machine };
    return { ...(cur.finished || { ok: true }), machine: cur.machine };
  };

  const createMatterDeploymentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name || name.length > 255) {
      return errorResp(400, "invalid_request", "Deployment name must be 1..255 characters");
    }
    const initialEvents = Array.isArray(req?.initial_events) ? req.initial_events : [];
    if (initialEvents.length < 1 || initialEvents.length > 50) {
      return errorResp(400, "invalid_request", "Deployment initial_events must have 1..50 events");
    }
    const envId = String(req?.environment_id ?? "").trim();
    if (!envId) return errorResp(400, "invalid_request", "environment_id cannot be empty");
    const agentId = typeof req?.agent === "string" ? req.agent : String(req?.agent?.id ?? "");
    if (!agentId) return errorResp(400, "invalid_request", "agent id cannot be empty");
    const agent = await storage.getAgent(principal.workspaceId, agentId);
    if (!agent || agent.archived_at_ms != null) {
      return errorResp(404, "not_found", `Agent ${agentId} was not found or is archived`);
    }
    const agentVersion = Number(req?.agent?.version ?? agent.version ?? 1);
    const now = Date.now();
    let schedule = null;
    let nextRunAtMs = null;
    if (req?.schedule) {
      const expr = String(req.schedule.expression || "").trim();
      const tz = String(req.schedule.timezone || "UTC").trim();
      if (!expr || expr.split(/\s+/u).length !== 5) {
        return errorResp(400, "invalid_request", "Cron schedule expression must have 5 fields");
      }
      nextRunAtMs = now + 60_000;
      schedule = {
        type: "cron",
        expression: expr,
        timezone: tz,
        last_run_at: null,
        upcoming_runs_at: [new Date(nextRunAtMs).toISOString()],
      };
    }
    const rec = {
      workspace_id: principal.workspaceId,
      id:
        typeof req?.deployment_id === "string" && req.deployment_id.trim()
          ? req.deployment_id.trim()
          : nextId("mdep"),
      revision: 1,
      name,
      description: req?.description ?? null,
      agent_id: agentId,
      agent_version: agentVersion,
      environment_id: envId,
      status: "active",
      paused_reason: null,
      schedule,
      channel_binding: req?.channel_binding ?? null,
      initial_events: initialEvents,
      resources: Array.isArray(req?.resources) ? req.resources : [],
      vault_ids: Array.isArray(req?.vault_ids) ? req.vault_ids : [],
      budget: req?.budget ?? null,
      metadata: req?.metadata && typeof req.metadata === "object" ? req.metadata : {},
      next_run_at_ms: nextRunAtMs,
      last_run_at_ms: null,
      archived_at_ms: null,
      created_at_ms: now,
      updated_at_ms: now,
    };
    await storage.upsertBond(matterDepToBond(rec));
    return jsonResp(formatMatterDepJson(rec), 201);
  };

  const listMatterDeploymentsHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const qp = new URL(c.req.url).searchParams;
    const includeArchived = ["true", "1"].includes((qp.get("include_archived") || "").toLowerCase());
    const agentFilter = qp.get("agent_id");
    const statusFilter = qp.get("status");
    const bonds = await storage.listBonds(principal.workspaceId);
    const items = bonds
      .map(bondToMatterDep)
      .filter(Boolean)
      .filter((d) => includeArchived || d.archived_at_ms == null)
      .filter((d) => !agentFilter || d.agent_id === agentFilter)
      .filter((d) => !statusFilter || d.status === statusFilter)
      .sort((a, b) => (b.created_at_ms - a.created_at_ms) || b.id.localeCompare(a.id));
    return jsonResp({ data: items.map(formatMatterDepJson), next_page: null });
  };

  const getMatterDeploymentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToMatterDep(
      await storage.getBond(principal.workspaceId, c.req.param("deploymentId")),
    );
    if (!rec) return errorResp(404, "not_found", "Deployment not found");
    return jsonResp(formatMatterDepJson(rec));
  };

  const updateMatterDeploymentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToMatterDep(
      await storage.getBond(principal.workspaceId, c.req.param("deploymentId")),
    );
    if (!rec) return errorResp(404, "not_found", "Deployment not found");
    if (rec.archived_at_ms != null) {
      return errorResp(409, "conflict", "Archived deployment cannot be updated");
    }
    const patch = await c.req.json().catch(() => ({}));
    const updated = {
      ...rec,
      ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.environment_id !== undefined ? { environment_id: String(patch.environment_id) } : {}),
      ...(patch.initial_events !== undefined ? { initial_events: patch.initial_events } : {}),
      ...(patch.channel_binding !== undefined ? { channel_binding: patch.channel_binding } : {}),
      revision: Number(rec.revision ?? 1) + 1,
      updated_at_ms: Date.now(),
    };
    await storage.upsertBond(matterDepToBond(updated));
    return jsonResp(formatMatterDepJson(updated));
  };

  const pauseMatterDeploymentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToMatterDep(
      await storage.getBond(principal.workspaceId, c.req.param("deploymentId")),
    );
    if (!rec) return errorResp(404, "not_found", "Deployment not found");
    if (rec.archived_at_ms != null) return errorResp(409, "conflict", "Deployment is archived");
    if (rec.status === "paused") return jsonResp(formatMatterDepJson(rec));
    const m = matterDepMachineFromRec(rec);
    const res = driveMatterDepStep(m, { kind: "StartPauseManual" }, [
      { kind: "PersistDeploymentStateOk", value: true },
    ]);
    if (!res.ok) return errorResp(409, "conflict", res.error || "pause rejected");
    const updated = {
      ...rec,
      status: "paused",
      paused_reason: { type: "manual" },
      revision: Number(rec.revision ?? 1) + 1,
      updated_at_ms: Date.now(),
    };
    await storage.upsertBond(matterDepToBond(updated));
    return jsonResp(formatMatterDepJson(updated));
  };

  const unpauseMatterDeploymentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToMatterDep(
      await storage.getBond(principal.workspaceId, c.req.param("deploymentId")),
    );
    if (!rec) return errorResp(404, "not_found", "Deployment not found");
    if (rec.archived_at_ms != null) return errorResp(409, "conflict", "Deployment is archived");
    if (rec.status === "active") return jsonResp(formatMatterDepJson(rec));
    const m = matterDepMachineFromRec(rec);
    const res = driveMatterDepStep(m, { kind: "StartUnpause" }, [
      { kind: "PersistDeploymentStateOk", value: true },
    ]);
    if (!res.ok) return errorResp(409, "conflict", res.error || "unpause rejected");
    const updated = {
      ...rec,
      status: "active",
      paused_reason: null,
      revision: Number(rec.revision ?? 1) + 1,
      updated_at_ms: Date.now(),
    };
    await storage.upsertBond(matterDepToBond(updated));
    return jsonResp(formatMatterDepJson(updated));
  };

  const archiveMatterDeploymentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToMatterDep(
      await storage.getBond(principal.workspaceId, c.req.param("deploymentId")),
    );
    if (!rec) return errorResp(404, "not_found", "Deployment not found");
    if (rec.archived_at_ms != null) return jsonResp(formatMatterDepJson(rec));
    const m = matterDepMachineFromRec(rec);
    const res = driveMatterDepStep(m, { kind: "StartArchiveDeployment" }, [
      { kind: "PersistDeploymentStateOk", value: true },
    ]);
    if (!res.ok) return errorResp(409, "conflict", res.error || "archive rejected");
    const now = Date.now();
    const updated = {
      ...rec,
      archived_at_ms: now,
      paused_reason: null,
      next_run_at_ms: null,
      revision: Number(rec.revision ?? 1) + 1,
      updated_at_ms: now,
    };
    await storage.upsertBond(matterDepToBond(updated));
    return jsonResp(formatMatterDepJson(updated));
  };

  const executeMatterDeploymentRun = async (c, storage, rec, triggerContext, now) => {
    const runId = nextId("mrun");
    const triggerKind =
      triggerContext.type === "schedule"
        ? "Schedule"
        : triggerContext.type === "channel"
          ? "Channel"
          : "Manual";
    const m = matterDepMachineFromRec(rec);
    const agent = await storage.getAgent(rec.workspace_id, rec.agent_id);
    if (!agent || agent.archived_at_ms != null) {
      const r1 = driveMatterDepStep(
        m,
        { kind: "StartTriggerRun", trigger: triggerKind },
        [{ kind: "AdmitRunRecordOk", value: true }, { kind: "Rejected" }],
      );
      if (r1.machine.state.run_phase === "FinalizingRun") {
        driveMatterDepStep(r1.machine, { kind: "StartFinalizeFailedRun" }, [
          { kind: "FinalizeRunRecordOk", value: true },
        ]);
      }
      const errObj = {
        type: "agent_archived_error",
        message: `Agent ${rec.agent_id} was not found or is archived`,
      };
      const pausedDep = {
        ...rec,
        status: "paused",
        paused_reason: { type: "error", error: { type: errObj.type } },
        revision: Number(rec.revision ?? 1) + 1,
        updated_at_ms: now,
      };
      await storage.upsertBond(matterDepToBond(pausedDep));
      const failedRun = {
        workspace_id: rec.workspace_id,
        id: runId,
        deployment_id: rec.id,
        deployment_revision: rec.revision ?? 1,
        agent_id: rec.agent_id,
        agent_version: rec.agent_version ?? 1,
        trigger_context: triggerContext,
        session_id: null,
        error: errObj,
        status: "failed",
        created_at_ms: now,
        updated_at_ms: now,
      };
      await storage.upsertBond(matterDepRunToBond(failedRun));
      return failedRun;
    }

    const sessionId = `sess_${runId}`;
    const res = driveMatterDepStep(
      m,
      { kind: "StartTriggerRun", trigger: triggerKind },
      [
        { kind: "AdmitRunRecordOk", value: true },
        { kind: "LaunchKernelSessionOk", value: sessionId },
        { kind: "FinalizeRunRecordOk", value: true },
      ],
    );
    if (!res.ok) throw new Error(res.error || "deployment run FSM rejected");

    await storage.createSession({
      workspace_id: rec.workspace_id,
      session_id: sessionId,
      agent_id: rec.agent_id,
      agent_version: rec.agent_version ?? 1,
      config: {
        environment_id: rec.environment_id,
        deployment_id: rec.id,
        deployment_run_id: runId,
        vault_ids: rec.vault_ids ?? [],
        resources: rec.resources ?? [],
        ...(rec.budget ? { budget: rec.budget } : {}),
        ...(rec.channel_binding ? { matter_channel: rec.channel_binding } : {}),
      },
      now_ms: now,
    });
    const hotStore = storage.forSession(rec.workspace_id, sessionId);
    await hotStore.ensureThread("main", now);
    const events = (rec.initial_events || []).map((ev, idx) => ({
      event_id: `ev_${runId}_${idx}`,
      event_type: typeof ev?.type === "string" ? ev.type : "user.message",
      dedupe_key: `mdep:${runId}:init:${idx}`,
      payload: ev,
      is_user_input: true,
      created_at_ms: now,
    }));
    if (events.length > 0) {
      const appendResult = await hotStore.appendUserEvents("main", events, now, "matter_deployment_run");
      if (afterUserEventsAppend) {
        await afterUserEventsAppend({
          c,
          url: new URL(c.req.url),
          workspaceId: rec.workspace_id,
          sessionId,
          threadId: "main",
          hotStore,
          appendResult,
        }).catch(() => {});
      }
    }
    const updatedDep = {
      ...rec,
      last_run_at_ms: now,
      revision: Number(rec.revision ?? 1) + 1,
      updated_at_ms: now,
      ...(rec.schedule ? { next_run_at_ms: now + 60_000 } : {}),
    };
    await storage.upsertBond(matterDepToBond(updatedDep));
    const launchedRun = {
      workspace_id: rec.workspace_id,
      id: runId,
      deployment_id: rec.id,
      deployment_revision: rec.revision ?? 1,
      agent_id: rec.agent_id,
      agent_version: rec.agent_version ?? 1,
      trigger_context: triggerContext,
      session_id: sessionId,
      error: null,
      status: "launched",
      created_at_ms: now,
      updated_at_ms: now,
    };
    await storage.upsertBond(matterDepRunToBond(launchedRun));
    return launchedRun;
  };

  const runMatterDeploymentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToMatterDep(
      await storage.getBond(principal.workspaceId, c.req.param("deploymentId")),
    );
    if (!rec) return errorResp(404, "not_found", "Deployment not found");
    if (rec.archived_at_ms != null || rec.status !== "active") {
      return errorResp(409, "conflict", `Deployment ${rec.id} is not active`);
    }
    const run = await executeMatterDeploymentRun(c, storage, rec, { type: "manual" }, Date.now());
    return jsonResp(formatMatterDepRunJson(run));
  };

  const tickMatterDeploymentsHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const now = Number.isFinite(Number(req?.now_ms)) ? Number(req.now_ms) : Date.now();
    const bonds = await storage.listBonds(principal.workspaceId);
    const due = bonds
      .map(bondToMatterDep)
      .filter(Boolean)
      .filter((d) => d.archived_at_ms == null && d.status === "active" && d.next_run_at_ms != null && d.next_run_at_ms <= now);
    const triggered = [];
    for (const dep of due) {
      const run = await executeMatterDeploymentRun(
        c,
        storage,
        dep,
        { type: "schedule", scheduled_at: new Date(dep.next_run_at_ms).toISOString() },
        now,
      );
      triggered.push(formatMatterDepRunJson(run));
    }
    return jsonResp({
      workspace_id: principal.workspaceId,
      checked_at_ms: now,
      triggered_runs: triggered,
    });
  };

  const listMatterDeploymentRunsHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const qp = new URL(c.req.url).searchParams;
    const depFilter = qp.get("deployment_id");
    const trigFilter = qp.get("trigger_type");
    const hasErrRaw = qp.get("has_error");
    const hasErrFilter =
      hasErrRaw === "true" ? true : hasErrRaw === "false" ? false : null;
    const bonds = await storage.listBonds(principal.workspaceId);
    const runs = bonds
      .map(bondToMatterDepRun)
      .filter(Boolean)
      .filter((r) => !depFilter || r.deployment_id === depFilter)
      .filter((r) => !trigFilter || r.trigger_context?.type === trigFilter)
      .filter((r) => hasErrFilter === null || (r.error != null) === hasErrFilter)
      .sort((a, b) => (b.created_at_ms - a.created_at_ms) || b.id.localeCompare(a.id));
    return jsonResp({ data: runs.map(formatMatterDepRunJson), next_page: null });
  };

  const getMatterDeploymentRunHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const run = bondToMatterDepRun(
      await storage.getBond(principal.workspaceId, c.req.param("runId")),
    );
    if (!run) return errorResp(404, "not_found", "Deployment run not found");
    return jsonResp(formatMatterDepRunJson(run));
  };

  app.post("/v1/bonds/matter/deployments/tick", tickMatterDeploymentsHandler);
  for (const prefix of ["/v1/deployments", "/v1/bonds/matter/deployments"]) {
    app.post(prefix, createMatterDeploymentHandler);
    app.get(prefix, listMatterDeploymentsHandler);
    app.get(`${prefix}/:deploymentId`, getMatterDeploymentHandler);
    app.post(`${prefix}/:deploymentId`, updateMatterDeploymentHandler);
    app.patch(`${prefix}/:deploymentId`, updateMatterDeploymentHandler);
    app.post(`${prefix}/:deploymentId/pause`, pauseMatterDeploymentHandler);
    app.post(`${prefix}/:deploymentId/unpause`, unpauseMatterDeploymentHandler);
    app.post(`${prefix}/:deploymentId/archive`, archiveMatterDeploymentHandler);
    app.post(`${prefix}/:deploymentId/run`, runMatterDeploymentHandler);
  }
  for (const prefix of ["/v1/deployment_runs", "/v1/bonds/matter/deployment_runs"]) {
    app.get(prefix, listMatterDeploymentRunsHandler);
    app.get(`${prefix}/:runId`, getMatterDeploymentRunHandler);
  }

  // 3h. Dreams Memory Consolidation (`/v1/dreams*`, `INV-S32`, `INV-L32`, `INV-S12` redaction safe)
  const DREAM_BOND_KIND = "dream";
  const bondToDream = (b) =>
    b && b.kind === DREAM_BOND_KIND && b.config && typeof b.config === "object" ? b.config : null;
  const dreamToBond = (rec) => ({
    workspace_id: rec.workspace_id,
    bond_id: rec.id,
    kind: DREAM_BOND_KIND,
    endpoint: rec.model?.id || "local-demo",
    config: rec,
    status: rec.archived_at_ms != null ? "archived" : rec.status,
    created_at_ms: rec.created_at_ms,
    updated_at_ms: rec.updated_at_ms,
  });
  const formatDreamJson = (rec) => ({
    id: rec.id,
    type: "dream",
    workspace_id: rec.workspace_id,
    status: rec.status,
    inputs: rec.inputs ?? [],
    instructions: rec.instructions ?? null,
    model: rec.model,
    output_behavior: rec.output_behavior,
    outputs: rec.outputs ?? [],
    session_id: rec.session_id ?? null,
    error: rec.error ?? null,
    usage: rec.usage ?? {
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
    },
    created_at: new Date(rec.created_at_ms).toISOString(),
    ended_at: rec.ended_at_ms != null ? new Date(rec.ended_at_ms).toISOString() : null,
    archived_at: rec.archived_at_ms != null ? new Date(rec.archived_at_ms).toISOString() : null,
  });
  const normalizeDreamMemPath = (raw) => {
    try {
      return normalizeMemoryPath(raw);
    } catch {
      return String(raw || "").trim().replace(/^\/+/u, "").replace(/\/+/gu, "/");
    }
  };
  const sha256HexStr = async (str) => {
    const bytes = new TextEncoder().encode(str);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  };
  const deduplicateDreamMemories = (docs, sessions, instructions) => {
    const byPath = new Map();
    for (const d of docs) {
      const p = normalizeDreamMemPath(d.path);
      const c = String(d.content || "").trim();
      if (!p || !c) continue;
      if (!byPath.has(p)) byPath.set(p, c);
      else if (byPath.get(p) !== c && !byPath.get(p).includes(c)) {
        byPath.set(p, `${byPath.get(p)}\n\n${c}`);
      }
    }
    for (const s of sessions) {
      if (s.excerpts.length === 0 && !s.title) continue;
      const safeId = String(s.session_id).replace(/[^A-Za-z0-9_-]/gu, "_");
      const lines = [s.title ? `# ${s.title}` : `# Session ${s.session_id}`];
      if (instructions) lines.push(`Focus: ${String(instructions).trim()}`);
      for (const ex of s.excerpts) lines.push(`- ${ex}`);
      byPath.set(`sessions/${safeId}.md`, lines.join("\n"));
    }
    return Array.from(byPath.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, content]) => ({ path, content }));
  };
  const driveDreamMachine = (machine, input, outcomes) => {
    let cur = tryStepDream(machine, input);
    if (!cur.ok) return { ok: false, error: cur.message, machine };
    let idx = 0;
    while (cur.effects.length > 0 && cur.machine.activeFrame !== null) {
      const outcome = outcomes[idx] ?? { kind: "Rejected" };
      idx += 1;
      cur = tryStepDream(cur.machine, { kind: "Resume", outcome });
      if (!cur.ok) return { ok: false, error: cur.message, machine: cur.machine };
    }
    const viol = checkDreamInvariants(cur.machine.state);
    if (viol) return { ok: false, error: `${viol.id}: ${viol.message}`, machine: cur.machine };
    return { ...(cur.finished || { ok: true }), machine: cur.machine };
  };

  const executeCloudDream = async (storage, rec) => {
    if (rec.status !== "pending") return rec;
    const nowStart = Date.now();
    let working = { ...rec, status: "running", revision: (rec.revision ?? 1) + 1, updated_at_ms: nowStart };
    await storage.upsertBond(dreamToBond(working));

    const docs = [];
    const sessions = [];
    let loadOk = true;
    let errMsg = null;
    for (const inp of working.inputs || []) {
      if (inp.type === "memory_store") {
        const st = await storage.getMemoryStore(working.workspace_id, inp.memory_store_id);
        if (!st) {
          loadOk = false;
          errMsg = `Input memory store ${inp.memory_store_id} was not found`;
          break;
        }
        const mems = await storage.listMemories(working.workspace_id, inp.memory_store_id);
        for (const m of mems) {
          const found = await storage.getMemoryById(
            working.workspace_id,
            inp.memory_store_id,
            m.memory_id,
          );
          const hv = found?.head_version;
          // INV-S12 + INV-S32: strictly exclude redacted tombstones!
          if (!hv || hv.redacted_at_ms != null || !hv.inline_content) continue;
          docs.push({ path: found.memory.path, content: hv.inline_content });
        }
      } else if (inp.type === "sessions") {
        for (const sid of inp.session_ids || []) {
          const exists = await storage.sessionExists(working.workspace_id, sid);
          if (!exists) {
            loadOk = false;
            errMsg = `Input session ${sid} was not found`;
            break;
          }
          sessions.push({ session_id: sid, title: null, excerpts: [] });
        }
        if (!loadOk) break;
      }
    }

    const m = initialDreamMachine();
    if (!loadOk) {
      driveDreamMachine(m, { kind: "StartExecuteDream" }, [
        { kind: "LoadNonRedactedInputsOk", value: false },
      ]);
      const nowEnd = Date.now();
      const failed = {
        ...working,
        status: "failed",
        error: { type: "execution_error", message: errMsg || "input missing" },
        ended_at_ms: nowEnd,
        revision: working.revision + 1,
        updated_at_ms: nowEnd,
      };
      await storage.upsertBond(dreamToBond(failed));
      return failed;
    }

    const curated = deduplicateDreamMemories(docs, sessions, working.instructions);
    // Cancel fence: re-read authoritative status before writing output!
    const latest = bondToDream(await storage.getBond(working.workspace_id, working.id));
    const stillRunning = latest && latest.status === "running";
    if (!stillRunning) {
      driveDreamMachine(m, { kind: "StartExecuteDream" }, [
        { kind: "LoadNonRedactedInputsOk", value: true },
        { kind: "CurateMemoryDocumentsOk", value: curated },
        { kind: "CheckNotCanceledOk", value: false },
      ]);
      return latest || working;
    }

    const nowWrite = Date.now();
    let targetStoreId;
    if (working.output_behavior?.type === "update_existing") {
      targetStoreId = working.output_behavior.memory_store_id;
    } else {
      targetStoreId = nextId("ms");
      await storage.createMemoryStore({
        workspace_id: working.workspace_id,
        store_id: targetStoreId,
        name: `Dream Output ${working.id}`,
        description: `Curated memories generated by dream ${working.id}`,
        created_at_ms: nowWrite,
        updated_at_ms: nowWrite,
      });
    }
    for (const doc of curated) {
      const existing = await storage.getMemoryByPath(working.workspace_id, targetStoreId, doc.path);
      const expectedVersion = existing?.memory?.version ?? null;
      const bytes = new TextEncoder().encode(doc.content);
      const sha = await sha256HexStr(doc.content);
      await storage.writeMemoryCas({
        workspace_id: working.workspace_id,
        store_id: targetStoreId,
        candidate_memory_id: nextId("mem"),
        version_id: nextId("mver"),
        path: doc.path,
        content: doc.content,
        content_sha256: sha,
        size_bytes: bytes.byteLength,
        expected_version: expectedVersion,
        now_ms: nowWrite,
      });
    }

    const fin = driveDreamMachine(m, { kind: "StartExecuteDream" }, [
      { kind: "LoadNonRedactedInputsOk", value: true },
      { kind: "CurateMemoryDocumentsOk", value: curated },
      { kind: "CheckNotCanceledOk", value: true },
      { kind: "WriteCuratedMemoryStoreOk", value: targetStoreId },
      { kind: "PersistDreamCompletedOk", value: true },
    ]);
    if (!fin.ok) throw new Error(fin.error || "dream consolidation FSM rejected");

    const nowDone = Date.now();
    const completed = {
      ...working,
      status: "completed",
      outputs: [{ type: "memory_store", memory_store_id: targetStoreId }],
      error: null,
      ended_at_ms: nowDone,
      revision: working.revision + 1,
      updated_at_ms: nowDone,
    };
    await storage.upsertBond(dreamToBond(completed));
    return completed;
  };

  app.post("/v1/dreams", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const inputs = Array.isArray(req?.inputs) ? req.inputs : [];
    if (inputs.length === 0) {
      return errorResp(400, "invalid_request", "Dream inputs must be non-empty");
    }
    const model =
      typeof req?.model === "string"
        ? { id: req.model }
        : req?.model && typeof req.model === "object"
          ? { id: String(req.model.id || ""), ...(req.model.speed ? { speed: req.model.speed } : {}) }
          : { id: "" };
    if (!model.id || model.id.length > 256) {
      return errorResp(400, "invalid_request", "Dream model id must be 1..256 chars");
    }
    const outputBehavior = req?.output_behavior || { type: "create_new" };
    for (const inp of inputs) {
      if (inp?.type === "memory_store") {
        if (!(await storage.getMemoryStore(principal.workspaceId, inp.memory_store_id))) {
          return errorResp(404, "not_found", `Memory store ${inp.memory_store_id} was not found`);
        }
      } else if (inp?.type === "sessions") {
        for (const sid of inp.session_ids || []) {
          if (!(await storage.sessionExists(principal.workspaceId, sid))) {
            return errorResp(404, "not_found", `Session ${sid} was not found`);
          }
        }
      } else {
        return errorResp(400, "invalid_request", "Invalid dream input entry");
      }
    }
    if (outputBehavior.type === "update_existing") {
      if (!(await storage.getMemoryStore(principal.workspaceId, outputBehavior.memory_store_id))) {
        return errorResp(
          404,
          "not_found",
          `Output memory store ${outputBehavior.memory_store_id} was not found`,
        );
      }
    }
    const now = Date.now();
    const rec = {
      id: typeof req?.dream_id === "string" && req.dream_id.trim() ? req.dream_id.trim() : nextId("drm"),
      workspace_id: principal.workspaceId,
      status: "pending",
      inputs,
      instructions: req?.instructions ?? null,
      model,
      output_behavior: outputBehavior,
      outputs: [],
      session_id: null,
      error: null,
      usage: {
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
      },
      revision: 1,
      created_at_ms: now,
      updated_at_ms: now,
      ended_at_ms: null,
      archived_at_ms: null,
    };
    await storage.upsertBond(dreamToBond(rec));
    if (req?.auto_execute === true) {
      const done = await executeCloudDream(storage, rec);
      return jsonResp(formatDreamJson(done), 201);
    }
    return jsonResp(formatDreamJson(rec), 201);
  });

  app.get("/v1/dreams", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const qp = new URL(c.req.url).searchParams;
    const includeArchived = ["true", "1"].includes((qp.get("include_archived") || "").toLowerCase());
    const statusFilter = qp.get("status");
    const bonds = await storage.listBonds(principal.workspaceId);
    const dreams = bonds
      .map(bondToDream)
      .filter(Boolean)
      .filter((d) => includeArchived || d.archived_at_ms == null)
      .filter((d) => !statusFilter || d.status === statusFilter)
      .sort((a, b) => (b.created_at_ms - a.created_at_ms) || b.id.localeCompare(a.id));
    return jsonResp({ data: dreams.map(formatDreamJson), next_page: null });
  });

  app.get("/v1/dreams/:dreamId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToDream(await storage.getBond(principal.workspaceId, c.req.param("dreamId")));
    if (!rec) return errorResp(404, "not_found", "Dream not found");
    return jsonResp(formatDreamJson(rec));
  });

  app.post("/v1/dreams/:dreamId/run", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToDream(await storage.getBond(principal.workspaceId, c.req.param("dreamId")));
    if (!rec) return errorResp(404, "not_found", "Dream not found");
    if (rec.status !== "pending") {
      return errorResp(409, "dream_not_pending", `Dream cannot run from status ${rec.status}`);
    }
    const done = await executeCloudDream(storage, rec);
    return jsonResp(formatDreamJson(done));
  });

  app.post("/v1/dreams/:dreamId/cancel", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToDream(await storage.getBond(principal.workspaceId, c.req.param("dreamId")));
    if (!rec) return errorResp(404, "not_found", "Dream not found");
    if (rec.status === "canceled") return jsonResp(formatDreamJson(rec));
    if (rec.status === "completed" || rec.status === "failed") {
      return errorResp(409, "dream_terminal", `Dream cannot be canceled from ${rec.status}`);
    }
    if (rec.status === "pending") {
      const m = initialDreamMachine();
      const fin = driveDreamMachine(m, { kind: "StartCancelPending" }, []);
      if (!fin.ok) return errorResp(409, "cancel_failed", fin.error || "cancel rejected");
    }
    const now = Date.now();
    const updated = {
      ...rec,
      status: "canceled",
      ended_at_ms: now,
      revision: (rec.revision ?? 1) + 1,
      updated_at_ms: now,
    };
    await storage.upsertBond(dreamToBond(updated));
    return jsonResp(formatDreamJson(updated));
  });

  app.post("/v1/dreams/:dreamId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToDream(await storage.getBond(principal.workspaceId, c.req.param("dreamId")));
    if (!rec) return errorResp(404, "not_found", "Dream not found");
    if (rec.archived_at_ms != null) return jsonResp(formatDreamJson(rec));
    if (rec.status === "pending" || rec.status === "running") {
      return errorResp(409, "dream_not_terminal", "Dream must be terminal before archiving");
    }
    const outRef = rec.outputs?.[0]?.memory_store_id ?? null;
    const outputWritten = rec.status === "completed" && outRef != null;
    const m = {
      state: {
        status:
          rec.status === "completed"
            ? "Completed"
            : rec.status === "failed"
              ? "Failed"
              : "Canceled",
        exec_phase: "Settled",
        archived: false,
        cancel_requested: rec.status === "canceled",
        redacted_leaked: false,
        inputs_loaded: outputWritten,
        curation_ready: outputWritten,
        output_written: outputWritten,
        ambiguous_write: false,
        terminal_rank: 1,
        archived_rank: 0,
        output_writes: outputWritten ? 1 : 0,
        curated_batch: outputWritten ? [] : null,
        output_store: outputWritten ? outRef : null,
      },
      activeFrame: null,
    };
    const fin = driveDreamMachine(m, { kind: "StartArchiveDream" }, [
      { kind: "PersistDreamArchivedOk", value: true },
    ]);
    if (!fin.ok) return errorResp(409, "archive_failed", fin.error || "archive rejected");
    const now = Date.now();
    const updated = {
      ...rec,
      archived_at_ms: now,
      revision: (rec.revision ?? 1) + 1,
      updated_at_ms: now,
    };
    await storage.upsertBond(dreamToBond(updated));
    return jsonResp(formatDreamJson(updated));
  });

  return { evaluateCloudAdmission };
}
