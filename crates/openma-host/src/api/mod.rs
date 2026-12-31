//! Axum CMA v2 HTTP + SSE Control Plane Router.
//!
//! Modularized cleanly across focused HTTP route domains:
//! - `sessions`: `/v1/agents`, `/v1/sessions`
//! - `events`: `/events`, `/compact`, `/threads/*`, `/offload`, `/tiering/sweep`, `/outcomes`
//! - `stream`: HTTP + SSE backlog drain & live tail (`/stream`, `/threads/:id/stream`)
//! - `bonds`: `/v1/bonds`, `/v1/bonds/{code-mode,matter,server-tools}/*`
//! - `vault`: `/v1/vaults` & encrypted credentials + MCP cache invalidation
//! - `resources`: `/v1/skills`, `/v1/files`, `/v1/memory_stores`, `/v1/usage`

mod bonds;
mod dreams;
mod egress;
mod environments;
mod events;
mod governance;
mod resources;
mod sessions;
mod stream;
mod tunnels;
mod vault;
mod workflows;

pub use events::resolve_claim_check_threshold_from_env;

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use openma_core::bonds::AuthPrincipal;
use openma_storage::{
    BlobStorePort, EventLogTieringService, ImmutableManifestCache, InMemoryBlobStore,
    StorageError, StoragePort,
};
use tokio::sync::Notify;
use tower_http::cors::CorsLayer;

use crate::admission::CompositeAdmissionHook;
use crate::auth::{AuthError, AuthShell};
use crate::doorbell::SessionDoorbell;
use crate::egress_gateway::EgressGatewayService;
use crate::idempotency::HttpIdempotencyStore;
use crate::ports::{
    AdmissionHookPort, CodeModeBondPort, EnvironmentBondFactory, MatterBondPort, McpBondPort,
    ServerToolBondPort,
};
use crate::vault::{VaultKeyring, VaultService};

use bonds::{
    archive_matter_deployment, create_matter_deployment, get_matter_deployment,
    get_matter_deployment_run, ingest_matter_inbound, invoke_server_tool, list_bonds,
    list_matter_deployment_runs, list_matter_deployments, pause_matter_deployment,
    run_code_mode_step, run_matter_deployment, tick_matter_deployments, unpause_matter_deployment,
    update_matter_deployment, upsert_bond,
};
use dreams::{archive_dream, cancel_dream, create_dream, get_dream, list_dreams, run_dream};
use environments::{
    archive_environment, archive_environment_build, complete_environment_build, create_environment,
    create_environment_build, create_environment_build_for_env, delete_environment,
    delete_environment_build, get_environment, get_environment_build,
    get_environment_build_dockerfile, get_environment_build_for_env, invalidate_environment_build,
    list_environment_builds, list_environment_builds_for_env, list_environments,
    materialize_environment_build, plan_environment_layers, update_environment,
    update_environment_build,
};
use events::{
    append_events, archive_thread_route, compact_session, get_session_outcomes_route,
    get_thread_head, list_events, list_session_threads_route, list_thread_events_route,
    offload_thread_route, sweep_dormant_threads_route,
};
use governance::{
    get_whitebox_pricing, get_workspace_quota, set_whitebox_pricing, set_workspace_quota,
};
use resources::{
    create_file, create_memory_store, create_skill_version, delete_file, delete_memory,
    delete_memory_store, delete_skill, delete_skill_version, get_file, get_file_content,
    get_memory, get_memory_store, get_skill, get_skill_version, get_skill_version_content,
    get_usage, list_files, list_memory_stores, list_memory_versions, list_or_get_memories,
    list_skill_versions, list_skills, redact_memory_version, update_memory_store, upsert_skill,
    write_memory,
};
use sessions::{
    add_session_resource, archive_agent, archive_session, create_agent, create_session,
    delete_session, delete_session_resource, get_agent, get_model, get_session,
    get_session_resource, get_session_trajectory, list_agent_versions, list_agents, list_models,
    list_session_resources, list_sessions, update_agent, update_session,
};
use stream::{stream_session, stream_thread_events};
use tunnels::{
    archive_tunnel, archive_tunnel_certificate, create_tunnel, create_tunnel_certificate,
    get_tunnel, get_tunnel_certificate, list_tunnel_certificates, list_tunnels,
    reveal_tunnel_token, rotate_tunnel_token, verify_tunnel_token,
};
use vault::{
    archive_credential, archive_vault, create_vault, delete_credential, delete_vault,
    get_credential, get_vault, list_credentials, list_vaults, update_credential, update_vault,
    upsert_credential,
};
use workflows::{
    ack_workflow_run, cancel_workflow_run, complete_workflow_run, create_session_workflow_run,
    create_workflow_run, delete_workflow_run, get_workflow_run, list_session_workflow_runs,
    list_workflow_runs,
};

#[derive(Clone)]
pub struct AppState {
    pub storage: Arc<dyn StoragePort>,
    pub blob_store: Arc<dyn BlobStorePort>,
    /// Shared immutable manifest LRU cache eliminating redundant `manifest.json` OSS GET RTTs.
    pub manifest_cache: Arc<ImmutableManifestCache>,
    /// Optional Northbound OSS-First Zstd Claim-Check threshold (`None` when no external blob store
    /// is attached, or `OPENMA_CLAIM_CHECK_BYTES=0`). Keeps Southbound DB rows strictly compact.
    pub claim_check_threshold_bytes: Option<usize>,
    pub auth: Arc<dyn AuthShell>,
    pub vault: Arc<VaultService>,
    pub egress_gateway: Arc<EgressGatewayService>,
    pub idempotency: Arc<HttpIdempotencyStore>,
    pub doorbell: Arc<SessionDoorbell>,
    pub controller_wake: Arc<Notify>,
    pub mcp_port: Option<Arc<dyn McpBondPort>>,
    pub code_mode_port: Option<Arc<dyn CodeModeBondPort>>,
    pub matter_port: Option<Arc<dyn MatterBondPort>>,
    pub server_tool_port: Option<Arc<dyn ServerToolBondPort>>,
    pub env_factory: Option<Arc<dyn EnvironmentBondFactory>>,
    pub admission: Arc<dyn AdmissionHookPort>,
    pub mcp_wake: Arc<Notify>,
    pub mcp_ready_notify: Arc<Notify>,
    id_seq: Arc<AtomicU64>,
}

impl AppState {
    pub fn new(storage: Arc<dyn StoragePort>, auth: Arc<dyn AuthShell>) -> Self {
        let vault = Arc::new(VaultService::new(
            storage.clone(),
            Arc::new(VaultKeyring::from_env()),
        ));
        let egress_gateway = Arc::new(EgressGatewayService::new(storage.clone(), vault.clone()));
        let admission: Arc<dyn AdmissionHookPort> =
            Arc::new(CompositeAdmissionHook::from_env(storage.clone()));
        Self {
            storage,
            blob_store: Arc::new(InMemoryBlobStore::new()),
            manifest_cache: Arc::new(ImmutableManifestCache::new(256)),
            claim_check_threshold_bytes: None,
            auth,
            vault,
            egress_gateway,
            idempotency: Arc::new(HttpIdempotencyStore::new()),
            doorbell: Arc::new(SessionDoorbell::new()),
            controller_wake: Arc::new(Notify::new()),
            mcp_port: None,
            code_mode_port: None,
            matter_port: None,
            server_tool_port: None,
            env_factory: None,
            admission,
            mcp_wake: Arc::new(Notify::new()),
            mcp_ready_notify: Arc::new(Notify::new()),
            id_seq: Arc::new(AtomicU64::new(1)),
        }
    }

    pub fn with_vault_keyring(mut self, keyring: Arc<VaultKeyring>) -> Self {
        self.vault = Arc::new(VaultService::new(self.storage.clone(), keyring));
        self.egress_gateway = Arc::new(EgressGatewayService::new(
            self.storage.clone(),
            self.vault.clone(),
        ));
        self
    }

    pub fn with_blob_store(mut self, blob_store: Arc<dyn BlobStorePort>) -> Self {
        self.blob_store = blob_store;
        if self.claim_check_threshold_bytes.is_none() {
            self.claim_check_threshold_bytes = resolve_claim_check_threshold_from_env();
        }
        self
    }

    pub fn with_claim_check_threshold(mut self, threshold_bytes: Option<usize>) -> Self {
        self.claim_check_threshold_bytes = threshold_bytes.filter(|&b| b > 0);
        self
    }

    pub fn tiering_service(&self) -> EventLogTieringService {
        EventLogTieringService::new(self.storage.clone(), self.blob_store.clone())
            .with_claim_check_threshold(self.claim_check_threshold_bytes)
            .with_manifest_cache(self.manifest_cache.clone())
    }

    pub fn with_vault_service(mut self, vault: Arc<VaultService>) -> Self {
        self.vault = vault;
        self.egress_gateway = Arc::new(EgressGatewayService::new(
            self.storage.clone(),
            self.vault.clone(),
        ));
        self
    }

    pub fn with_egress_gateway(mut self, egress_gateway: Arc<EgressGatewayService>) -> Self {
        self.egress_gateway = egress_gateway;
        self
    }

    pub fn with_mcp_port(mut self, mcp_port: Arc<dyn McpBondPort>) -> Self {
        self.mcp_port = Some(mcp_port);
        self
    }

    pub fn with_code_mode_port(mut self, code_mode_port: Arc<dyn CodeModeBondPort>) -> Self {
        self.code_mode_port = Some(code_mode_port);
        self
    }

    pub fn with_matter_port(mut self, matter_port: Arc<dyn MatterBondPort>) -> Self {
        self.matter_port = Some(matter_port);
        self
    }

    pub fn with_server_tool_port(mut self, server_tool_port: Arc<dyn ServerToolBondPort>) -> Self {
        self.server_tool_port = Some(server_tool_port);
        self
    }

    pub fn with_env_factory(mut self, env_factory: Arc<dyn EnvironmentBondFactory>) -> Self {
        self.env_factory = Some(env_factory);
        self
    }

    pub fn with_admission_hook(mut self, admission: Arc<dyn AdmissionHookPort>) -> Self {
        self.admission = admission;
        self
    }

    fn now_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    fn next_id(&self, prefix: &str) -> String {
        let n = self.id_seq.fetch_add(1, Ordering::Relaxed);
        format!("{prefix}_{}_{n}", self.now_ms())
    }
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/auth/session", get(get_auth_session))
        .route(
            "/v1/governance/quota",
            get(get_workspace_quota)
                .post(set_workspace_quota)
                .put(set_workspace_quota),
        )
        .route(
            "/v1/governance/pricing",
            get(get_whitebox_pricing)
                .post(set_whitebox_pricing)
                .put(set_whitebox_pricing),
        )
        .route(
            "/v1/workflow_runs",
            post(create_workflow_run).get(list_workflow_runs),
        )
        .route(
            "/v1/workflow_runs/{run_id}",
            get(get_workflow_run).delete(delete_workflow_run),
        )
        .route(
            "/v1/workflow_runs/{run_id}/complete",
            post(complete_workflow_run),
        )
        .route(
            "/v1/workflow_runs/{run_id}/cancel",
            post(cancel_workflow_run),
        )
        .route("/v1/workflow_runs/{run_id}/ack", post(ack_workflow_run))
        .route(
            "/v1/sessions/{session_id}/workflow_runs",
            post(create_session_workflow_run).get(list_session_workflow_runs),
        )
        .route("/v1/models", get(list_models))
        .route("/v1/models/{model_id}", get(get_model))
        .route(
            "/v1/environments",
            post(create_environment).get(list_environments),
        )
        .route(
            "/v1/environments/{env_id}",
            get(get_environment)
                .post(update_environment)
                .patch(update_environment)
                .delete(delete_environment),
        )
        .route(
            "/v1/environments/{env_id}/archive",
            post(archive_environment),
        )
        .route(
            "/v1/environments/{env_id}/plan-layers",
            post(plan_environment_layers),
        )
        .route(
            "/v1/environments/{env_id}/builds",
            post(create_environment_build_for_env).get(list_environment_builds_for_env),
        )
        .route(
            "/v1/environments/{env_id}/builds/{build_id}",
            get(get_environment_build_for_env),
        )
        .route(
            "/v1/environment_builds",
            post(create_environment_build).get(list_environment_builds),
        )
        .route(
            "/v1/environment_builds/{build_id}",
            get(get_environment_build)
                .post(update_environment_build)
                .patch(update_environment_build)
                .delete(delete_environment_build),
        )
        .route(
            "/v1/environment_builds/{build_id}/complete",
            post(complete_environment_build),
        )
        .route(
            "/v1/environment_builds/{build_id}/materialize",
            post(materialize_environment_build),
        )
        .route(
            "/v1/environment_builds/{build_id}/dockerfile",
            get(get_environment_build_dockerfile),
        )
        .route(
            "/v1/environment_builds/{build_id}/invalidate",
            post(invalidate_environment_build),
        )
        .route(
            "/v1/environment_builds/{build_id}/archive",
            post(archive_environment_build),
        )
        .route("/v1/agents", post(create_agent).get(list_agents))
        .route(
            "/v1/agents/{agent_id}",
            get(get_agent).post(update_agent).patch(update_agent),
        )
        .route("/v1/agents/{agent_id}/versions", get(list_agent_versions))
        .route("/v1/agents/{agent_id}/archive", post(archive_agent))
        .route("/v1/sessions", post(create_session).get(list_sessions))
        .route(
            "/v1/sessions/{session_id}",
            get(get_session)
                .post(update_session)
                .patch(update_session)
                .delete(delete_session),
        )
        .route("/v1/sessions/{session_id}/archive", post(archive_session))
        .route(
            "/v1/sessions/{session_id}/resources",
            get(list_session_resources).post(add_session_resource),
        )
        .route(
            "/v1/sessions/{session_id}/resources/{resource_id}",
            get(get_session_resource).delete(delete_session_resource),
        )
        .route(
            "/v1/sessions/{session_id}/trajectory",
            get(get_session_trajectory),
        )
        .route(
            "/v1/sessions/{session_id}/events",
            post(append_events).get(list_events),
        )
        .route(
            "/v1/sessions/{session_id}/events/stream",
            get(stream_session),
        )
        .route("/v1/sessions/{session_id}/compact", post(compact_session))
        .route("/v1/sessions/{session_id}/stream", get(stream_session))
        .route(
            "/v1/sessions/{session_id}/threads",
            get(list_session_threads_route),
        )
        .route(
            "/v1/sessions/{session_id}/outcomes",
            get(get_session_outcomes_route),
        )
        .route(
            "/v1/sessions/{session_id}/threads/{thread_id}",
            get(get_thread_head),
        )
        .route(
            "/v1/sessions/{session_id}/threads/{thread_id}/archive",
            post(archive_thread_route),
        )
        .route(
            "/v1/sessions/{session_id}/threads/{thread_id}/events",
            get(list_thread_events_route),
        )
        .route(
            "/v1/sessions/{session_id}/threads/{thread_id}/events/stream",
            get(stream_thread_events),
        )
        .route(
            "/v1/sessions/{session_id}/threads/{thread_id}/stream",
            get(stream_thread_events),
        )
        .route(
            "/v1/sessions/{session_id}/threads/{thread_id}/offload",
            post(offload_thread_route),
        )
        .route("/v1/internal/tiering/sweep", post(sweep_dormant_threads_route))
        .route("/v1/bonds", post(upsert_bond).get(list_bonds))
        .route("/v1/tunnels", post(create_tunnel).get(list_tunnels))
        .route("/v1/tunnels/{tunnel_id}", get(get_tunnel))
        .route("/v1/tunnels/{tunnel_id}/archive", post(archive_tunnel))
        .route(
            "/v1/tunnels/{tunnel_id}/reveal_token",
            post(reveal_tunnel_token),
        )
        .route(
            "/v1/tunnels/{tunnel_id}/rotate_token",
            post(rotate_tunnel_token),
        )
        .route(
            "/v1/tunnels/{tunnel_id}/verify_token",
            post(verify_tunnel_token),
        )
        .route(
            "/v1/tunnels/{tunnel_id}/certificates",
            post(create_tunnel_certificate).get(list_tunnel_certificates),
        )
        .route(
            "/v1/tunnels/{tunnel_id}/certificates/{certificate_id}",
            get(get_tunnel_certificate),
        )
        .route(
            "/v1/tunnels/{tunnel_id}/certificates/{certificate_id}/archive",
            post(archive_tunnel_certificate),
        )
        .route("/v1/dreams", post(create_dream).get(list_dreams))
        .route("/v1/dreams/{dream_id}", get(get_dream))
        .route("/v1/dreams/{dream_id}/run", post(run_dream))
        .route("/v1/dreams/{dream_id}/cancel", post(cancel_dream))
        .route("/v1/dreams/{dream_id}/archive", post(archive_dream))
        .route("/v1/vaults", post(create_vault).get(list_vaults))
        .route(
            "/v1/vaults/{vault_id}",
            get(get_vault)
                .post(update_vault)
                .patch(update_vault)
                .delete(delete_vault),
        )
        .route("/v1/vaults/{vault_id}/archive", post(archive_vault))
        .route(
            "/v1/vaults/{vault_id}/credentials",
            post(upsert_credential).get(list_credentials),
        )
        .route(
            "/v1/vaults/{vault_id}/credentials/{credential_id}",
            get(get_credential)
                .post(update_credential)
                .patch(update_credential)
                .delete(delete_credential),
        )
        .route(
            "/v1/vaults/{vault_id}/credentials/{credential_id}/archive",
            post(archive_credential),
        )
        .route("/v1/skills", post(upsert_skill).get(list_skills))
        .route(
            "/v1/skills/{skill_id}",
            get(get_skill).delete(delete_skill),
        )
        .route(
            "/v1/skills/{skill_id}/versions",
            get(list_skill_versions).post(create_skill_version),
        )
        .route(
            "/v1/skills/{skill_id}/versions/{version}",
            get(get_skill_version).delete(delete_skill_version),
        )
        .route(
            "/v1/skills/{skill_id}/versions/{version}/content",
            get(get_skill_version_content),
        )
        .route("/v1/files", post(create_file).get(list_files))
        .route("/v1/files/{file_id}", get(get_file).delete(delete_file))
        .route("/v1/files/{file_id}/content", get(get_file_content))
        .route(
            "/v1/memory-stores",
            post(create_memory_store).get(list_memory_stores),
        )
        .route(
            "/v1/memory_stores",
            post(create_memory_store).get(list_memory_stores),
        )
        .route(
            "/v1/memory-stores/{store_id}",
            get(get_memory_store)
                .post(update_memory_store)
                .patch(update_memory_store)
                .delete(delete_memory_store),
        )
        .route(
            "/v1/memory_stores/{store_id}",
            get(get_memory_store)
                .post(update_memory_store)
                .patch(update_memory_store)
                .delete(delete_memory_store),
        )
        .route(
            "/v1/memory-stores/{store_id}/memories",
            post(write_memory).get(list_or_get_memories),
        )
        .route(
            "/v1/memory_stores/{store_id}/memories",
            post(write_memory).get(list_or_get_memories),
        )
        .route(
            "/v1/memory-stores/{store_id}/memories/{memory_id}",
            get(get_memory).delete(delete_memory),
        )
        .route(
            "/v1/memory_stores/{store_id}/memories/{memory_id}",
            get(get_memory).delete(delete_memory),
        )
        .route(
            "/v1/memory-stores/{store_id}/memories/{memory_id}/versions",
            get(list_memory_versions),
        )
        .route(
            "/v1/memory_stores/{store_id}/memories/{memory_id}/versions",
            get(list_memory_versions),
        )
        .route(
            "/v1/memory-stores/{store_id}/versions/{version_id}/redact",
            post(redact_memory_version),
        )
        .route(
            "/v1/memory_stores/{store_id}/versions/{version_id}/redact",
            post(redact_memory_version),
        )
        .route("/v1/usage", get(get_usage))
        .route("/v1/bonds/code-mode/runs", post(run_code_mode_step))
        .route("/v1/bonds/matter/inbound", post(ingest_matter_inbound))
        .route(
            "/v1/bonds/matter/deployments",
            post(create_matter_deployment).get(list_matter_deployments),
        )
        .route(
            "/v1/bonds/matter/deployments/tick",
            post(tick_matter_deployments),
        )
        .route(
            "/v1/bonds/matter/deployments/{deployment_id}",
            get(get_matter_deployment)
                .post(update_matter_deployment)
                .patch(update_matter_deployment),
        )
        .route(
            "/v1/bonds/matter/deployments/{deployment_id}/pause",
            post(pause_matter_deployment),
        )
        .route(
            "/v1/bonds/matter/deployments/{deployment_id}/unpause",
            post(unpause_matter_deployment),
        )
        .route(
            "/v1/bonds/matter/deployments/{deployment_id}/archive",
            post(archive_matter_deployment),
        )
        .route(
            "/v1/bonds/matter/deployments/{deployment_id}/run",
            post(run_matter_deployment),
        )
        .route(
            "/v1/bonds/matter/deployment_runs",
            get(list_matter_deployment_runs),
        )
        .route(
            "/v1/bonds/matter/deployment_runs/{run_id}",
            get(get_matter_deployment_run),
        )
        // Standard CMA Beta Deployments routes backed directly by OpenMatter (`bonds/matter`)
        .route(
            "/v1/deployments",
            post(create_matter_deployment).get(list_matter_deployments),
        )
        .route(
            "/v1/deployments/{deployment_id}",
            get(get_matter_deployment)
                .post(update_matter_deployment)
                .patch(update_matter_deployment),
        )
        .route(
            "/v1/deployments/{deployment_id}/pause",
            post(pause_matter_deployment),
        )
        .route(
            "/v1/deployments/{deployment_id}/unpause",
            post(unpause_matter_deployment),
        )
        .route(
            "/v1/deployments/{deployment_id}/archive",
            post(archive_matter_deployment),
        )
        .route(
            "/v1/deployments/{deployment_id}/run",
            post(run_matter_deployment),
        )
        .route("/v1/deployment_runs", get(list_matter_deployment_runs))
        .route(
            "/v1/deployment_runs/{run_id}",
            get(get_matter_deployment_run),
        )
        .route("/v1/acp/registry", get(list_acp_registry))
        .route("/v1/bonds/server-tools/invoke", post(invoke_server_tool))
        .route("/v1/oma/egress/resolve", post(egress::resolve_egress_host))
        .route("/v1/oma/egress/sign", post(egress::sign_egress_leaf))
        .route(
            "/v1/oma/egress/forward",
            post(egress::forward_egress_request),
        )
        .layer(CorsLayer::permissive())
        .with_state(state)
}

pub(super) fn json_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(serde_json::json!({
            "error": { "code": code, "message": message.into() }
        })),
    )
        .into_response()
}

pub(super) fn map_auth_err(err: AuthError) -> Response {
    json_error(StatusCode::UNAUTHORIZED, err.code, err.message)
}

pub(super) fn map_storage_err(err: StorageError) -> Response {
    match err {
        StorageError::NotFound(m) => json_error(StatusCode::NOT_FOUND, "not_found", m),
        StorageError::Duplicate(m) => json_error(StatusCode::CONFLICT, "duplicate", m),
        StorageError::CasConflict { entity, detail } => json_error(
            StatusCode::CONFLICT,
            "cas_conflict",
            format!("{entity}: {detail}"),
        ),
        StorageError::LeaseFenceRejected { expected_epoch } => json_error(
            StatusCode::CONFLICT,
            "lease_fence_rejected",
            format!("stale lease epoch {expected_epoch}"),
        ),
        StorageError::Backend(m) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "storage_error", m),
    }
}

pub(super) fn require_auth(state: &AppState, headers: &HeaderMap) -> Result<AuthPrincipal, Response> {
    state.auth.authenticate(headers).map_err(map_auth_err)
}

async fn get_auth_session(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let oidc_jwks_configured = std::env::var("OPENMA_AUTH_JWKS_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .is_some()
        || std::env::var("OPENMA_AUTH_JWKS_JSON")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .is_some();
    let jwt_hs256_configured = std::env::var("OPENMA_AUTH_JWT_SECRET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .is_some();
    let trusted_proxy_configured = std::env::var("OPENMA_AUTH_PROXY_SECRET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .is_some();
    let auth_kind = if headers.contains_key("x-openma-proxy-signature") {
        "trusted_proxy"
    } else if headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim_start_matches("Bearer ").split('.').count() == 3)
        .unwrap_or(false)
    {
        if oidc_jwks_configured {
            "oidc_jwks"
        } else {
            "jwt_hs256"
        }
    } else {
        "api_key"
    };
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "authenticated": true,
            "workspace_id": principal.workspace_id,
            "subject_id": principal.subject_id,
            "scopes": principal.scopes,
            "auth_kind": auth_kind,
            "diagnostics": {
                "oidc_jwks_configured": oidc_jwks_configured,
                "jwt_hs256_configured": jwt_hs256_configured,
                "trusted_proxy_configured": trusted_proxy_configured,
                "jwks_fsm": "jwks_key_cache_v1",
            },
        })),
    )
        .into_response()
}

async fn healthz() -> impl IntoResponse {
    let preset = crate::model_port::resolve_default_llm_preset();
    #[allow(unused_mut)]
    let mut db = vec!["inmemory"];
    #[cfg(feature = "db-sqlite")]
    db.push("sqlite");
    #[cfg(feature = "db-postgres")]
    db.push("postgres");
    #[cfg(feature = "db-mysql")]
    db.push("mysql");

    #[allow(unused_mut)]
    let mut bonds: Vec<&'static str> = vec!["env-remote-http"];
    #[cfg(feature = "bond-env-local")]
    bonds.push("env-local");
    #[cfg(feature = "bond-mcp")]
    bonds.push("mcp");
    #[cfg(feature = "bond-code-mode")]
    bonds.push("code-mode");
    #[cfg(feature = "bond-matter")]
    bonds.push("matter");
    #[cfg(feature = "bond-server-tool")]
    bonds.push("server-tool");
    #[cfg(feature = "bond-acp")]
    bonds.push("acp");
    #[cfg(feature = "bond-acp-harness")]
    bonds.push("acp-harness");

    Json(serde_json::json!({
        "status": "ok",
        "version": "2.0.0-alpha.0",
        "capabilities": {
            "db": db,
            "llm": openma_core::llm::LlmWireProvider::enabled_providers(),
            "bonds": bonds,
            "default_llm": preset,
        }
    }))
}

async fn list_acp_registry(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_auth(&state, &headers) {
        return resp;
    }
    Json(serde_json::json!({
        "data": openma_core::acp_harness::pinned_acp_registry_catalog(),
        "pinned_refs": openma_core::acp_harness::pinned_acp_registry_refs(),
    }))
    .into_response()
}

