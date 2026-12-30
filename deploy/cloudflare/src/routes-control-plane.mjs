/**
 * Open Managed Agents v2 — Control-Plane Hono Routes (Models, Environments,
 * Single-Flight Environment Builds, White-Box Governance Quota/Pricing, & Workflow Runs).
 *
 * Single source of truth (`deploy/shared/routes-control-plane.mjs`, synced zero-drift into both
 * `deploy/vercel/src/routes-control-plane.mjs` and `deploy/cloudflare/src/routes-control-plane.mjs`).
 */

import { CORS_HEADERS, errorResp, jsonResp, nextId } from "./auth-shell.mjs";
import {
  initialMachine as initialTunnelMachine,
  tryStep as tryStepTunnel,
  checkInvariants as checkTunnelLifecycleInvariants,
} from "./tunnel-lifecycle-fsm.mjs";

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

  return { evaluateCloudAdmission };
}
