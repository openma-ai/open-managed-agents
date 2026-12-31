//! CMA `/v1/environments` + `/v1/environment_builds` Control Plane & BuildKit/Snapshot Layer DAG.
//!
//! Two cleanly separated first-class entities:
//! 1. `environment` (`env_*`, `bonds.kind = "environment_template"`):
//!    Declarative template specification (packages, networking, base image, pluggable `prep_strategy`).
//! 2. `environment_build` (`envb_*`, `bonds.kind = "environment_build"`, `endpoint = top_layer_key`):
//!    Content-addressed Single-Flight BuildKit / Snapshot materialization entity chaining
//!    `L0 (BaseImage) -> L1 (EnvPackages)? -> L2..Lk (Stacked GitHub Repo Overlays)*`, with
//!    automatic parent build linkage (`parent_build_id`), `INV-S19` secret-scrubbed gate, and
//!    `invalidate` (`gone`) cache eviction.
//!
//! Both entities live cleanly outside the 16+2 Pure Kernel tables via the generic `bonds` registry,
//! preserving 4-dialect parity (PG / MySQL / SQLite / D1) and Ring 1 Bond-agnosticism (`INV-S5`).

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::acp_harness::resolve_environment_acp_install;
use openma_core::egress::EnvironmentNetworkPolicy;
use openma_core::env_layers::{
    EnvLayerPlanRequest, EnvLayerStackPlan, EnvPackagesSpec, EnvPrepBackend, EnvPrepStrategy,
    EnvironmentBuildRecord, EnvironmentBuildStatus, GithubRepoLayerInput, SanitizedGithubRepoRef,
    apply_environment_build_transition, normalize_mount_path, plan_environment_layer_stack,
    render_buildkit_dockerfile, sanitize_repo_url, validate_commit_sha,
};
use openma_core::pomdp::format_iso8601_ms;
use openma_core::protocol::{
    BondRecord, CreateEnvironmentRequest, UpdateEnvironmentRequest,
};
use serde::Deserialize;

use super::{AppState, json_error, map_storage_err, require_auth};

pub const ENV_TEMPLATE_BOND_KIND: &str = "environment_template";
pub const ENV_BUILD_BOND_KIND: &str = "environment_build";

fn bond_to_environment_json(b: &BondRecord) -> serde_json::Value {
    let cfg = &b.config;
    let archived_at = if b.status == "archived" {
        let ts = cfg
            .get("archived_at_ms")
            .and_then(|v| v.as_i64())
            .unwrap_or(b.updated_at_ms);
        serde_json::Value::String(format_iso8601_ms(ts))
    } else {
        serde_json::Value::Null
    };
    let mut out = serde_json::json!({
        "id": b.bond_id,
        "type": "environment",
        "workspace_id": b.workspace_id,
        "name": cfg.get("name").and_then(|v| v.as_str()).unwrap_or(&b.bond_id),
        "description": cfg.get("description").cloned().unwrap_or(serde_json::Value::Null),
        "config": cfg.get("config").cloned().unwrap_or_else(|| serde_json::json!({ "type": "cloud" })),
        "metadata": cfg.get("metadata").cloned().unwrap_or_else(|| serde_json::json!({})),
        "scope": cfg.get("scope").cloned().unwrap_or(serde_json::Value::Null),
        "prep_strategy": cfg.get("prep_strategy").cloned().unwrap_or_else(|| serde_json::json!("build_kit_first")),
        "status": b.status,
        "archived_at": archived_at,
        "created_at": format_iso8601_ms(b.created_at_ms),
        "updated_at": format_iso8601_ms(b.updated_at_ms),
        "created_at_ms": b.created_at_ms,
        "updated_at_ms": b.updated_at_ms,
    });
    if let Some(oma) = cfg.get("_oma")
        && !oma.is_null()
        && let Some(obj) = out.as_object_mut()
    {
        obj.insert("_oma".to_string(), oma.clone());
    }
    out
}

pub(super) async fn create_environment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateEnvironmentRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.name.trim().is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "environment name cannot be empty",
        );
    }
    let now = state.now_ms();
    let env_id = req.environment_id.unwrap_or_else(|| state.next_id("env"));
    let env_config = if req.config.is_null() {
        serde_json::json!({
            "type": "cloud",
            "networking": { "type": "unrestricted" },
            "packages": { "apt": [], "cargo": [], "gem": [], "go": [], "npm": [], "pip": [] }
        })
    } else {
        req.config
    };
    if let Err(err) = EnvironmentNetworkPolicy::try_from_environment_config(&env_config) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request", &err);
    }
    let metadata = if req.metadata.is_object() {
        req.metadata
    } else {
        serde_json::json!({})
    };
    let prep_strategy = req.prep_strategy.unwrap_or_default();
    let endpoint = env_config
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("cloud")
        .to_string();
    let mut stored_cfg = serde_json::json!({
        "name": req.name.trim(),
        "description": req.description,
        "config": env_config,
        "metadata": metadata,
        "scope": req.scope,
        "prep_strategy": prep_strategy,
    });
    if let Some(oma) = req._oma
        && let Some(obj) = stored_cfg.as_object_mut()
    {
        obj.insert("_oma".to_string(), oma);
    }
    let bond = BondRecord {
        workspace_id: principal.workspace_id,
        bond_id: env_id,
        kind: ENV_TEMPLATE_BOND_KIND.to_string(),
        endpoint,
        config: stored_cfg,
        status: "active".to_string(),
        created_at_ms: now,
        updated_at_ms: now,
    };
    match state.storage.upsert_bond(bond).await {
        Ok(saved) => (StatusCode::CREATED, Json(bond_to_environment_json(&saved))).into_response(),
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Deserialize)]
pub(super) struct ListEnvironmentsQuery {
    #[serde(default)]
    include_archived: bool,
}

pub(super) async fn list_environments(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListEnvironmentsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_bonds(&principal.workspace_id).await {
        Ok(bonds) => {
            let data: Vec<serde_json::Value> = bonds
                .into_iter()
                .filter(|b| b.kind == ENV_TEMPLATE_BOND_KIND)
                .filter(|b| query.include_archived || b.status != "archived")
                .map(|b| bond_to_environment_json(&b))
                .collect();
            Json(serde_json::json!({ "data": data, "next_page": null })).into_response()
        }
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn get_environment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(env_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .get_bond(&principal.workspace_id, &env_id)
        .await
    {
        Ok(Some(b)) if b.kind == ENV_TEMPLATE_BOND_KIND => {
            Json(bond_to_environment_json(&b)).into_response()
        }
        Ok(_) => json_error(StatusCode::NOT_FOUND, "not_found", "environment not found"),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn update_environment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(env_id): Path<String>,
    Json(req): Json<UpdateEnvironmentRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut bond = match state
        .storage
        .get_bond(&principal.workspace_id, &env_id)
        .await
    {
        Ok(Some(b)) if b.kind == ENV_TEMPLATE_BOND_KIND => b,
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "not_found", "environment not found"),
        Err(e) => return map_storage_err(e),
    };
    if let Some(obj) = bond.config.as_object_mut() {
        if let Some(name) = req.name {
            if name.trim().is_empty() {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "environment name cannot be empty",
                );
            }
            obj.insert("name".to_string(), serde_json::json!(name.trim()));
        }
        if let Some(desc) = req.description {
            obj.insert("description".to_string(), serde_json::json!(desc));
        }
        if let Some(cfg) = req.config {
            if let Err(err) = EnvironmentNetworkPolicy::try_from_environment_config(&cfg) {
                return json_error(StatusCode::BAD_REQUEST, "invalid_request", &err);
            }
            if let Some(ep) = cfg.get("type").and_then(|v| v.as_str()) {
                bond.endpoint = ep.to_string();
            }
            obj.insert("config".to_string(), cfg);
        }
        if let Some(meta) = req.metadata {
            obj.insert("metadata".to_string(), meta);
        }
        if let Some(scope) = req.scope {
            obj.insert("scope".to_string(), serde_json::json!(scope));
        }
        if let Some(strat) = req.prep_strategy {
            obj.insert("prep_strategy".to_string(), serde_json::json!(strat));
        }
        if let Some(oma) = req._oma {
            obj.insert("_oma".to_string(), oma);
        }
    }
    bond.updated_at_ms = state.now_ms();
    match state.storage.upsert_bond(bond).await {
        Ok(saved) => Json(bond_to_environment_json(&saved)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn archive_environment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(env_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut bond = match state
        .storage
        .get_bond(&principal.workspace_id, &env_id)
        .await
    {
        Ok(Some(b)) if b.kind == ENV_TEMPLATE_BOND_KIND => b,
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "not_found", "environment not found"),
        Err(e) => return map_storage_err(e),
    };
    let now = state.now_ms();
    if bond.status != "archived" {
        bond.status = "archived".to_string();
        bond.updated_at_ms = now;
        if let Some(obj) = bond.config.as_object_mut() {
            obj.insert("archived_at_ms".to_string(), serde_json::json!(now));
        }
    }
    match state.storage.upsert_bond(bond).await {
        Ok(saved) => Json(bond_to_environment_json(&saved)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn delete_environment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(env_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .get_bond(&principal.workspace_id, &env_id)
        .await
    {
        Ok(Some(b)) if b.kind == ENV_TEMPLATE_BOND_KIND => {}
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "not_found", "environment not found"),
        Err(e) => return map_storage_err(e),
    }
    match state
        .storage
        .delete_bond(&principal.workspace_id, &env_id)
        .await
    {
        Ok(true) => Json(serde_json::json!({
            "id": env_id,
            "type": "environment_deleted",
            "deleted": true
        }))
        .into_response(),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "not_found", "environment not found"),
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct PlanEnvironmentLayersRequest {
    #[serde(default)]
    strategy: Option<EnvPrepStrategy>,
    #[serde(default)]
    sandbox_native_available: Option<bool>,
    #[serde(default)]
    buildkit_available: Option<bool>,
    #[serde(default)]
    base_image: Option<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    arch: Option<String>,
    #[serde(default)]
    github_repos: Vec<GithubRepoLayerInput>,
    #[serde(default)]
    acp_install: Option<serde_json::Value>,
    #[serde(default)]
    acp: Option<serde_json::Value>,
}

/// Computes the deterministic BuildKit-first / Snapshot-fallback Single-Flight layer DAG
/// (`Base -> EnvPackages? -> Stacked GitHub Repo Overlays*`) for this Environment template.
pub(super) async fn plan_environment_layers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(env_id): Path<String>,
    Json(req): Json<PlanEnvironmentLayersRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let bond = match state
        .storage
        .get_bond(&principal.workspace_id, &env_id)
        .await
    {
        Ok(Some(b)) if b.kind == ENV_TEMPLATE_BOND_KIND => b,
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "not_found", "environment not found"),
        Err(e) => return map_storage_err(e),
    };
    let stored_strategy: EnvPrepStrategy = bond
        .config
        .get("prep_strategy")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let packages: EnvPackagesSpec = bond
        .config
        .get("config")
        .and_then(|c| c.get("packages"))
        .and_then(|p| serde_json::from_value(p.clone()).ok())
        .unwrap_or_default();
    let image_alias = bond
        .config
        .get("_oma")
        .and_then(|o| o.get("sandbox_image"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let req_acp_cfg = serde_json::json!({
        "acp_install": req.acp_install,
        "acp": req.acp,
    });
    let acp_install = match resolve_environment_acp_install(&req_acp_cfg)
        .and_then(|opt| match opt {
            Some(v) => Ok(Some(v)),
            None => resolve_environment_acp_install(&bond.config),
        }) {
        Ok(v) => v,
        Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_acp_install", msg),
    };
    let plan_req = EnvLayerPlanRequest {
        workspace_id: principal.workspace_id,
        provider: req.provider.unwrap_or_else(|| bond.endpoint.clone()),
        base_image: req
            .base_image
            .or_else(|| image_alias.clone())
            .unwrap_or_else(|| "openma-base:latest".to_string()),
        image_alias,
        arch: req.arch,
        strategy: req.strategy.unwrap_or(stored_strategy),
        sandbox_native_available: req.sandbox_native_available.unwrap_or(false),
        buildkit_available: req.buildkit_available.unwrap_or(true),
        packages,
        pip_index_url: None,
        acp_install,
        github_repos: req.github_repos,
        setup_version: None,
    };
    match plan_environment_layer_stack(&plan_req) {
        Ok(plan) => Json(plan).into_response(),
        Err(msg) => json_error(StatusCode::BAD_REQUEST, "invalid_layer_plan", msg),
    }
}

// ---------------------------------------------------------------------------
// Entity 2: `environment_build` (`envb_*`) — Single-Flight BuildKit / Snapshot
// Materialized Layer Entity (`INV-S19`, `INV-L17`)
// ---------------------------------------------------------------------------

fn env_build_to_json(rec: &EnvironmentBuildRecord, single_flight_deduped: Option<bool>) -> serde_json::Value {
    let mut val = serde_json::to_value(rec).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = val.as_object_mut() {
        obj.insert(
            "created_at".to_string(),
            serde_json::Value::String(format_iso8601_ms(rec.created_at_ms)),
        );
        obj.insert(
            "updated_at".to_string(),
            serde_json::Value::String(format_iso8601_ms(rec.updated_at_ms)),
        );
        obj.insert(
            "completed_at".to_string(),
            rec.completed_at_ms
                .map(format_iso8601_ms)
                .map(serde_json::Value::String)
                .unwrap_or(serde_json::Value::Null),
        );
        obj.insert(
            "archived_at".to_string(),
            rec.archived_at_ms
                .map(format_iso8601_ms)
                .map(serde_json::Value::String)
                .unwrap_or(serde_json::Value::Null),
        );
        if let Some(deduped) = single_flight_deduped {
            obj.insert(
                "single_flight_deduped".to_string(),
                serde_json::Value::Bool(deduped),
            );
        }
    }
    val
}

fn bond_to_env_build(b: &BondRecord) -> Option<EnvironmentBuildRecord> {
    if b.kind != ENV_BUILD_BOND_KIND {
        return None;
    }
    serde_json::from_value::<EnvironmentBuildRecord>(b.config.clone()).ok()
}

fn env_build_to_bond(rec: &EnvironmentBuildRecord) -> BondRecord {
    BondRecord {
        workspace_id: rec.workspace_id.clone(),
        bond_id: rec.id.clone(),
        kind: ENV_BUILD_BOND_KIND.to_string(),
        endpoint: rec.top_layer_key.clone(),
        config: serde_json::to_value(rec).unwrap_or_else(|_| serde_json::json!({})),
        status: rec.status.as_str().to_string(),
        created_at_ms: rec.created_at_ms,
        updated_at_ms: rec.updated_at_ms,
    }
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct CreateEnvironmentBuildRequest {
    #[serde(default)]
    environment_id: Option<String>,
    #[serde(default)]
    build_id: Option<String>,
    #[serde(default)]
    parent_build_id: Option<String>,
    #[serde(default)]
    strategy: Option<EnvPrepStrategy>,
    #[serde(default)]
    sandbox_native_available: Option<bool>,
    #[serde(default)]
    buildkit_available: Option<bool>,
    #[serde(default)]
    base_image: Option<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    arch: Option<String>,
    #[serde(default)]
    github_repos: Vec<GithubRepoLayerInput>,
    #[serde(default)]
    acp_install: Option<serde_json::Value>,
    #[serde(default)]
    acp: Option<serde_json::Value>,
    #[serde(default)]
    artifact_ref: Option<String>,
    #[serde(default)]
    secrets_scrubbed: Option<bool>,
    #[serde(default)]
    force_rebuild: bool,
    #[serde(default)]
    metadata: serde_json::Value,
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct ListEnvironmentBuildsQuery {
    #[serde(default)]
    environment_id: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    backend: Option<String>,
    #[serde(default)]
    top_layer_key: Option<String>,
    #[serde(default)]
    include_archived: bool,
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct UpdateEnvironmentBuildRequest {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    artifact_ref: Option<String>,
    #[serde(default)]
    secrets_scrubbed: Option<bool>,
    #[serde(default)]
    error_message: Option<String>,
    #[serde(default)]
    metadata: Option<serde_json::Value>,
}

async fn create_environment_build_inner(
    state: &AppState,
    workspace_id: String,
    env_id: String,
    req: CreateEnvironmentBuildRequest,
) -> Response {
    let env_bond = match state.storage.get_bond(&workspace_id, &env_id).await {
        Ok(Some(b)) if b.kind == ENV_TEMPLATE_BOND_KIND => b,
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "not_found", "environment not found"),
        Err(e) => return map_storage_err(e),
    };
    if env_bond.status == "archived" {
        return json_error(
            StatusCode::CONFLICT,
            "environment_archived",
            "cannot build an archived environment",
        );
    }

    let stored_strategy: EnvPrepStrategy = env_bond
        .config
        .get("prep_strategy")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let packages: EnvPackagesSpec = env_bond
        .config
        .get("config")
        .and_then(|c| c.get("packages"))
        .and_then(|p| serde_json::from_value(p.clone()).ok())
        .unwrap_or_default();
    let image_alias = env_bond
        .config
        .get("_oma")
        .and_then(|o| o.get("sandbox_image"))
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let mut sanitized_repos = Vec::with_capacity(req.github_repos.len());
    for repo in &req.github_repos {
        let clean_url = match sanitize_repo_url(&repo.url) {
            Ok(u) => u,
            Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_github_repo", msg),
        };
        let mount_path = match normalize_mount_path(&repo.mount_path) {
            Ok(m) => m,
            Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_github_repo", msg),
        };
        let sha = match validate_commit_sha(&repo.resolved_commit_sha) {
            Ok(s) => s,
            Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_github_repo", msg),
        };
        sanitized_repos.push(SanitizedGithubRepoRef {
            url: clean_url,
            resolved_commit_sha: sha,
            requested_ref: repo.requested_ref.clone(),
            mount_path,
            is_private: repo.is_private,
        });
    }

    let sandbox_native_avail = req.sandbox_native_available.unwrap_or_else(|| {
        state
            .env_factory
            .as_ref()
            .is_some_and(|f| f.sandbox_native_available())
    });
    let req_acp_cfg = serde_json::json!({
        "acp_install": req.acp_install,
        "acp": req.acp,
    });
    let acp_install = match resolve_environment_acp_install(&req_acp_cfg)
        .and_then(|opt| match opt {
            Some(v) => Ok(Some(v)),
            None => resolve_environment_acp_install(&env_bond.config),
        }) {
        Ok(v) => v,
        Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_acp_install", msg),
    };
    let plan_req = EnvLayerPlanRequest {
        workspace_id: workspace_id.clone(),
        provider: req.provider.unwrap_or_else(|| env_bond.endpoint.clone()),
        base_image: req
            .base_image
            .or_else(|| image_alias.clone())
            .unwrap_or_else(|| "openma-base:latest".to_string()),
        image_alias,
        arch: req.arch,
        strategy: req.strategy.unwrap_or(stored_strategy),
        sandbox_native_available: sandbox_native_avail,
        buildkit_available: req.buildkit_available.unwrap_or(true),
        packages,
        pip_index_url: None,
        acp_install,
        github_repos: req.github_repos,
        setup_version: None,
    };
    let plan = match plan_environment_layer_stack(&plan_req) {
        Ok(p) => p,
        Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_layer_plan", msg),
    };

    let parent_layer_key = plan
        .layers
        .last()
        .and_then(|l| l.parent_layer_key.clone());

    let existing_bonds = match state.storage.list_bonds(&workspace_id).await {
        Ok(b) => b,
        Err(e) => return map_storage_err(e),
    };
    let existing_builds: Vec<EnvironmentBuildRecord> = existing_bonds
        .iter()
        .filter_map(bond_to_env_build)
        .collect();

    let now = state.now_ms();

    // Single-Flight content-addressed deduplication: reuse active `ready` or `building` build
    // for `(environment_id, top_layer_key, effective_backend)` when layer cache is enabled!
    if !plan.skip_layer_cache && !req.force_rebuild
        && let Some(mut hit) = existing_builds.iter().find(|b| {
            b.environment_id == env_id
                && b.top_layer_key == plan.top_layer_key
                && b.backend == plan.effective_backend
                && b.status.is_single_flight_reusable()
        }).cloned() {
            hit.cache_hits = hit.cache_hits.saturating_add(1);
            hit.updated_at_ms = now;
            return match state.storage.upsert_bond(env_build_to_bond(&hit)).await {
                Ok(_) => (StatusCode::OK, Json(env_build_to_json(&hit, Some(true)))).into_response(),
                Err(e) => map_storage_err(e),
            };
        }

    // Auto-resolve parent_build_id when stacking (e.g., GitHub overlay on top of EnvPackages build).
    let resolved_parent_build_id = req.parent_build_id.or_else(|| {
        let pkey = parent_layer_key.as_deref()?;
        existing_builds
            .iter()
            .find(|b| {
                b.environment_id == env_id
                    && b.top_layer_key == pkey
                    && b.status.is_single_flight_reusable()
            })
            .map(|b| b.id.clone())
    });

    let build_id = req.build_id.unwrap_or_else(|| state.next_id("envb"));
    let metadata = if req.metadata.is_object() {
        req.metadata
    } else {
        serde_json::json!({})
    };
    let mut rec = EnvironmentBuildRecord {
        id: build_id,
        record_type: "environment_build".to_string(),
        workspace_id,
        environment_id: env_id,
        parent_build_id: resolved_parent_build_id,
        strategy: plan.strategy,
        backend: plan.effective_backend,
        status: EnvironmentBuildStatus::Building,
        top_layer_key: plan.top_layer_key,
        parent_layer_key,
        skip_layer_cache: plan.skip_layer_cache,
        layers: plan.layers,
        github_repos: sanitized_repos,
        artifact_ref: None,
        secrets_scrubbed: false,
        build_epoch: 1,
        cache_hits: 0,
        error_message: None,
        metadata,
        created_at_ms: now,
        updated_at_ms: now,
        completed_at_ms: None,
        archived_at_ms: None,
    };

    if req.artifact_ref.is_some()
        && let Err(msg) = apply_environment_build_transition(
            &mut rec,
            EnvironmentBuildStatus::Ready,
            req.artifact_ref,
            Some(req.secrets_scrubbed.unwrap_or(true)),
            None,
            now,
        ) {
            return json_error(StatusCode::BAD_REQUEST, "invalid_build_transition", msg);
        }

    match state.storage.upsert_bond(env_build_to_bond(&rec)).await {
        Ok(_) => (
            StatusCode::CREATED,
            Json(env_build_to_json(&rec, Some(false))),
        )
            .into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn create_environment_build_for_env(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(env_id): Path<String>,
    Json(req): Json<CreateEnvironmentBuildRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    create_environment_build_inner(&state, principal.workspace_id, env_id, req).await
}

pub(super) async fn create_environment_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateEnvironmentBuildRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Some(env_id) = req
        .environment_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "environment_id is required",
        );
    };
    create_environment_build_inner(&state, principal.workspace_id, env_id, req).await
}

async fn list_environment_builds_inner(
    state: &AppState,
    workspace_id: &str,
    env_filter: Option<String>,
    query: ListEnvironmentBuildsQuery,
) -> Response {
    let target_env = env_filter.or(query.environment_id);
    let bonds = match state.storage.list_bonds(workspace_id).await {
        Ok(b) => b,
        Err(e) => return map_storage_err(e),
    };
    let data: Vec<serde_json::Value> = bonds
        .iter()
        .filter_map(bond_to_env_build)
        .filter(|b| target_env.as_deref().is_none_or(|eid| b.environment_id == eid))
        .filter(|b| {
            query.include_archived || b.status != EnvironmentBuildStatus::Archived
        })
        .filter(|b| {
            query
                .status
                .as_deref()
                .is_none_or(|st| b.status.as_str() == st)
        })
        .filter(|b| {
            query.backend.as_deref().is_none_or(|bk| {
                serde_json::to_value(b.backend)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_string))
                    .as_deref()
                    == Some(bk)
            })
        })
        .filter(|b| {
            query
                .top_layer_key
                .as_deref()
                .is_none_or(|k| b.top_layer_key == k)
        })
        .map(|b| env_build_to_json(&b, None))
        .collect();
    Json(serde_json::json!({ "data": data, "next_page": null })).into_response()
}

pub(super) async fn list_environment_builds_for_env(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(env_id): Path<String>,
    Query(query): Query<ListEnvironmentBuildsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    list_environment_builds_inner(&state, &principal.workspace_id, Some(env_id), query).await
}

pub(super) async fn list_environment_builds(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListEnvironmentBuildsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    list_environment_builds_inner(&state, &principal.workspace_id, None, query).await
}

pub(super) async fn get_environment_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(build_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .get_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(Some(b)) => match bond_to_env_build(&b) {
            Some(rec) => Json(env_build_to_json(&rec, None)).into_response(),
            None => json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "environment_build not found",
            ),
        },
        Ok(None) => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "environment_build not found",
        ),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn get_environment_build_for_env(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((env_id, build_id)): Path<(String, String)>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .get_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(Some(b)) => match bond_to_env_build(&b) {
            Some(rec) if rec.environment_id == env_id => {
                Json(env_build_to_json(&rec, None)).into_response()
            }
            _ => json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "environment_build not found",
            ),
        },
        Ok(None) => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "environment_build not found",
        ),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn update_environment_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(build_id): Path<String>,
    Json(req): Json<UpdateEnvironmentBuildRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match state
        .storage
        .get_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(Some(b)) => match bond_to_env_build(&b) {
            Some(r) => r,
            None => {
                return json_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    "environment_build not found",
                );
            }
        },
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "environment_build not found",
            );
        }
        Err(e) => return map_storage_err(e),
    };
    let now = state.now_ms();
    if let Some(meta) = req.metadata {
        rec.metadata = meta;
        rec.updated_at_ms = now;
    }
    if let Some(raw_status) = req.status {
        let next_status = match EnvironmentBuildStatus::parse(&raw_status) {
            Ok(s) => s,
            Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_status", msg),
        };
        if let Err(msg) = apply_environment_build_transition(
            &mut rec,
            next_status,
            req.artifact_ref,
            req.secrets_scrubbed,
            req.error_message,
            now,
        ) {
            return json_error(StatusCode::BAD_REQUEST, "invalid_build_transition", msg);
        }
    }
    match state.storage.upsert_bond(env_build_to_bond(&rec)).await {
        Ok(_) => Json(env_build_to_json(&rec, None)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn complete_environment_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(build_id): Path<String>,
    Json(req): Json<UpdateEnvironmentBuildRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match state
        .storage
        .get_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(Some(b)) => match bond_to_env_build(&b) {
            Some(r) => r,
            None => {
                return json_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    "environment_build not found",
                );
            }
        },
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "environment_build not found",
            );
        }
        Err(e) => return map_storage_err(e),
    };
    let next_status = if let Some(ref raw) = req.status {
        match EnvironmentBuildStatus::parse(raw) {
            Ok(s) => s,
            Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_status", msg),
        }
    } else if req.error_message.is_some() {
        EnvironmentBuildStatus::Failed
    } else {
        EnvironmentBuildStatus::Ready
    };
    let now = state.now_ms();
    if let Err(msg) = apply_environment_build_transition(
        &mut rec,
        next_status,
        req.artifact_ref,
        req.secrets_scrubbed,
        req.error_message,
        now,
    ) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_build_transition", msg);
    }
    match state.storage.upsert_bond(env_build_to_bond(&rec)).await {
        Ok(_) => Json(env_build_to_json(&rec, None)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn invalidate_environment_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(build_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match state
        .storage
        .get_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(Some(b)) => match bond_to_env_build(&b) {
            Some(r) => r,
            None => {
                return json_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    "environment_build not found",
                );
            }
        },
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "environment_build not found",
            );
        }
        Err(e) => return map_storage_err(e),
    };
    if let Err(msg) = apply_environment_build_transition(
        &mut rec,
        EnvironmentBuildStatus::Gone,
        None,
        None,
        None,
        state.now_ms(),
    ) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_build_transition", msg);
    }
    if let Some(ref factory) = state.env_factory {
        let _ = factory.invalidate_layer(&rec.top_layer_key);
    }
    match state.storage.upsert_bond(env_build_to_bond(&rec)).await {
        Ok(_) => Json(env_build_to_json(&rec, None)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

/// Eagerly materializes an `environment_build` via the attached `EnvironmentBondFactory`
/// (BuildKit CLI / Snapshot `.tar` Single-Flight cache), transitioning `building -> ready`
/// with a scrubbed `artifact_ref` (or `failed` on error) under `INV-S19`.
pub(super) async fn materialize_environment_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(build_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Some(ref factory) = state.env_factory else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "env_factory_unconfigured",
            "no environment bond factory attached for eager build materialization",
        );
    };
    let mut rec = match state
        .storage
        .get_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(Some(b)) => match bond_to_env_build(&b) {
            Some(r) => r,
            None => {
                return json_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    "environment_build not found",
                );
            }
        },
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "environment_build not found",
            );
        }
        Err(e) => return map_storage_err(e),
    };
    if rec.status == EnvironmentBuildStatus::Archived {
        return json_error(
            StatusCode::CONFLICT,
            "build_archived",
            "cannot materialize an archived environment_build",
        );
    }
    let now = state.now_ms();
    if matches!(
        rec.status,
        EnvironmentBuildStatus::Pending
            | EnvironmentBuildStatus::Failed
            | EnvironmentBuildStatus::Gone
    )
        && let Err(msg) = apply_environment_build_transition(
            &mut rec,
            EnvironmentBuildStatus::Building,
            None,
            None,
            None,
            now,
        ) {
            return json_error(StatusCode::BAD_REQUEST, "invalid_build_transition", msg);
        }
    let sandbox_native_avail = factory.sandbox_native_available();
    let buildkit_avail = factory.buildkit_available();
    let effective_backend = rec
        .strategy
        .resolve_backend_with_caps(sandbox_native_avail, buildkit_avail);
    let plan = EnvLayerStackPlan {
        strategy: rec.strategy,
        sandbox_native_available: sandbox_native_avail,
        buildkit_available: buildkit_avail,
        effective_backend,
        skip_layer_cache: rec.skip_layer_cache,
        layers: rec.layers.clone(),
        top_layer_key: rec.top_layer_key.clone(),
    };
    match factory.materialize_layer_plan(&plan).await {
        Ok(summary) => {
            rec.backend = summary.backend;
            if summary.layers_hit > 0 && summary.layers_built == 0 {
                rec.cache_hits = rec.cache_hits.saturating_add(1);
            }
            if let Err(msg) = apply_environment_build_transition(
                &mut rec,
                EnvironmentBuildStatus::Ready,
                Some(summary.artifact_ref),
                Some(true),
                None,
                state.now_ms(),
            ) {
                return json_error(StatusCode::BAD_REQUEST, "invalid_build_transition", msg);
            }
            if let Err(e) = state.storage.upsert_bond(env_build_to_bond(&rec)).await {
                return map_storage_err(e);
            }
            let mut body = env_build_to_json(&rec, None);
            if let Some(obj) = body.as_object_mut() {
                obj.insert(
                    "materialization".to_string(),
                    serde_json::json!({
                        "backend": summary.backend,
                        "layers_built": summary.layers_built,
                        "layers_hit": summary.layers_hit,
                        "single_flight_joins": summary.single_flight_joins,
                    }),
                );
            }
            Json(body).into_response()
        }
        Err(err_msg) => {
            let _ = apply_environment_build_transition(
                &mut rec,
                EnvironmentBuildStatus::Failed,
                None,
                None,
                Some(err_msg.clone()),
                state.now_ms(),
            );
            let _ = state.storage.upsert_bond(env_build_to_bond(&rec)).await;
            let _ = EnvPrepBackend::DirectLive; // ensure import used across configs
            json_error(
                StatusCode::BAD_GATEWAY,
                "build_materialization_failed",
                err_msg,
            )
        }
    }
}

/// Renders the deterministic, secret-safe multi-stage BuildKit `Dockerfile` (`# syntax=docker/dockerfile:1.7`)
/// for an existing `environment_build` (`envb_*`).
pub(super) async fn get_environment_build_dockerfile(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(build_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let rec = match state
        .storage
        .get_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(Some(b)) => match bond_to_env_build(&b) {
            Some(r) => r,
            None => {
                return json_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    "environment_build not found",
                );
            }
        },
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "environment_build not found",
            );
        }
        Err(e) => return map_storage_err(e),
    };
    let plan = EnvLayerStackPlan {
        strategy: rec.strategy,
        sandbox_native_available: rec.backend == EnvPrepBackend::SandboxNative,
        buildkit_available: rec.backend == EnvPrepBackend::BuildKit,
        effective_backend: rec.backend,
        skip_layer_cache: rec.skip_layer_cache,
        layers: rec.layers,
        top_layer_key: rec.top_layer_key,
    };
    let df = render_buildkit_dockerfile(&plan);
    (
        StatusCode::OK,
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )],
        df,
    )
        .into_response()
}

pub(super) async fn archive_environment_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(build_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match state
        .storage
        .get_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(Some(b)) => match bond_to_env_build(&b) {
            Some(r) => r,
            None => {
                return json_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    "environment_build not found",
                );
            }
        },
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "environment_build not found",
            );
        }
        Err(e) => return map_storage_err(e),
    };
    if let Err(msg) = apply_environment_build_transition(
        &mut rec,
        EnvironmentBuildStatus::Archived,
        None,
        None,
        None,
        state.now_ms(),
    ) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_build_transition", msg);
    }
    match state.storage.upsert_bond(env_build_to_bond(&rec)).await {
        Ok(_) => Json(env_build_to_json(&rec, None)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn delete_environment_build(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(build_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .get_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(Some(b)) if b.kind == ENV_BUILD_BOND_KIND => {}
        Ok(_) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "environment_build not found",
            );
        }
        Err(e) => return map_storage_err(e),
    }
    match state
        .storage
        .delete_bond(&principal.workspace_id, &build_id)
        .await
    {
        Ok(true) => Json(serde_json::json!({
            "id": build_id,
            "type": "environment_build_deleted",
            "deleted": true
        }))
        .into_response(),
        Ok(false) => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "environment_build not found",
        ),
        Err(e) => map_storage_err(e),
    }
}
