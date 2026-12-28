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
mod events;
mod resources;
mod sessions;
mod stream;
mod vault;

pub use events::resolve_claim_check_threshold_from_env;

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use openma_core::bonds::AuthPrincipal;
use openma_storage::{
    BlobStorePort, EventLogTieringService, ImmutableManifestCache, InMemoryBlobStore,
    StorageError, StoragePort,
};
use tokio::sync::Notify;
use tower_http::cors::CorsLayer;

use crate::auth::{AuthError, AuthShell};
use crate::doorbell::SessionDoorbell;
use crate::idempotency::HttpIdempotencyStore;
use crate::ports::{CodeModeBondPort, MatterBondPort, McpBondPort, ServerToolBondPort};
use crate::vault::{VaultKeyring, VaultService};

use bonds::{ingest_matter_inbound, invoke_server_tool, list_bonds, run_code_mode_step, upsert_bond};
use events::{
    append_events, archive_thread_route, compact_session, get_session_outcomes_route,
    get_thread_head, list_events, list_session_threads_route, list_thread_events_route,
    offload_thread_route, sweep_dormant_threads_route,
};
use resources::{
    create_file, create_memory_store, get_file, get_usage, list_files, list_memory_stores,
    list_memory_versions, list_or_get_memories, list_skill_versions, list_skills,
    redact_memory_version, upsert_skill, write_memory,
};
use sessions::{create_agent, create_session, get_agent, get_session, list_agents, list_sessions};
use stream::{stream_session, stream_thread_events};
use vault::{create_vault, delete_credential, list_credentials, list_vaults, upsert_credential};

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
    pub idempotency: Arc<HttpIdempotencyStore>,
    pub doorbell: Arc<SessionDoorbell>,
    pub controller_wake: Arc<Notify>,
    pub mcp_port: Option<Arc<dyn McpBondPort>>,
    pub code_mode_port: Option<Arc<dyn CodeModeBondPort>>,
    pub matter_port: Option<Arc<dyn MatterBondPort>>,
    pub server_tool_port: Option<Arc<dyn ServerToolBondPort>>,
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
        Self {
            storage,
            blob_store: Arc::new(InMemoryBlobStore::new()),
            manifest_cache: Arc::new(ImmutableManifestCache::new(256)),
            claim_check_threshold_bytes: None,
            auth,
            vault,
            idempotency: Arc::new(HttpIdempotencyStore::new()),
            doorbell: Arc::new(SessionDoorbell::new()),
            controller_wake: Arc::new(Notify::new()),
            mcp_port: None,
            code_mode_port: None,
            matter_port: None,
            server_tool_port: None,
            mcp_wake: Arc::new(Notify::new()),
            mcp_ready_notify: Arc::new(Notify::new()),
            id_seq: Arc::new(AtomicU64::new(1)),
        }
    }

    pub fn with_vault_keyring(mut self, keyring: Arc<VaultKeyring>) -> Self {
        self.vault = Arc::new(VaultService::new(self.storage.clone(), keyring));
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
        .route("/v1/agents", post(create_agent).get(list_agents))
        .route("/v1/agents/{agent_id}", get(get_agent))
        .route("/v1/sessions", post(create_session).get(list_sessions))
        .route("/v1/sessions/{session_id}", get(get_session))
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
        .route("/v1/vaults", post(create_vault).get(list_vaults))
        .route(
            "/v1/vaults/{vault_id}/credentials",
            post(upsert_credential).get(list_credentials),
        )
        .route(
            "/v1/vaults/{vault_id}/credentials/{credential_id}",
            delete(delete_credential),
        )
        .route("/v1/skills", post(upsert_skill).get(list_skills))
        .route("/v1/skills/{skill_id}/versions", get(list_skill_versions))
        .route("/v1/files", post(create_file).get(list_files))
        .route("/v1/files/{file_id}", get(get_file))
        .route(
            "/v1/memory-stores",
            post(create_memory_store).get(list_memory_stores),
        )
        .route(
            "/v1/memory-stores/{store_id}/memories",
            post(write_memory).get(list_or_get_memories),
        )
        .route(
            "/v1/memory-stores/{store_id}/memories/{memory_id}/versions",
            get(list_memory_versions),
        )
        .route(
            "/v1/memory-stores/{store_id}/versions/{version_id}/redact",
            post(redact_memory_version),
        )
        .route("/v1/usage", get(get_usage))
        .route("/v1/bonds/code-mode/runs", post(run_code_mode_step))
        .route("/v1/bonds/matter/inbound", post(ingest_matter_inbound))
        .route("/v1/bonds/server-tools/invoke", post(invoke_server_tool))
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

