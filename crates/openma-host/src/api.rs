//! Axum CMA v2 HTTP + SSE Control Plane Router.

use std::collections::VecDeque;
use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::{Path, Query, RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures_util::stream::{self, Stream};
use openma_core::bonds::AuthPrincipal;
use openma_core::metering::{MemoryAuditOp, normalize_memory_path, verify_memory_audit_rv};
use openma_core::pomdp::DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES;
use openma_core::protocol::{
    AgentRecord, AppendEventsRequest, AppendEventsResponse, BondRecord, CreateAgentRequest,
    CreateBondRequest, CreateFileRequest, CreateMemoryStoreRequest, CreateSessionRequest,
    CreateVaultRequest, CredentialSummary, FileRecord, MemoryStoreRecord, SessionEventRecord,
    SessionRecord, SessionWatermarkVector, UpsertCredentialRequest, UpsertSkillRequest,
    UsageTotals, VaultRecord, WriteMemoryRequest,
};
use openma_core::vault::{VaultLifecycleOp, verify_vault_lifecycle_rv};
use openma_storage::{
    BlobStorePort, EventLogTieringService, ImmutableManifestCache, InMemoryBlobStore,
    NewEventInput, StorageError, StoragePort, ThreadKey,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, broadcast};
use tower_http::cors::CorsLayer;

use crate::auth::{AuthError, AuthShell};
use crate::cold_offload_driver::{offload_thread_via_ilvm, sweep_dormant_threads_via_ilvm};
use crate::doorbell::{CmaDeltaStreamKind, DoorbellFrame, SessionDoorbell};
use crate::idempotency::{HttpIdempotencyStore, IdemLookup};
use crate::ports::{CodeModeBondPort, MatterBondPort, McpBondPort, ServerToolBondPort};
use crate::vault::{VaultKeyring, VaultService, VaultServiceError};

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

fn json_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(serde_json::json!({
            "error": { "code": code, "message": message.into() }
        })),
    )
        .into_response()
}

fn map_auth_err(err: AuthError) -> Response {
    json_error(StatusCode::UNAUTHORIZED, err.code, err.message)
}

fn map_storage_err(err: StorageError) -> Response {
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

fn require_auth(state: &AppState, headers: &HeaderMap) -> Result<AuthPrincipal, Response> {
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

async fn create_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateAgentRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let now = state.now_ms();
    let preset = crate::model_port::resolve_default_llm_preset();
    let provider = if req.provider.trim().is_empty() {
        preset.provider
    } else {
        req.provider
    };
    let model = if req.model.trim().is_empty() {
        preset.model
    } else {
        req.model
    };
    let agent = AgentRecord {
        workspace_id: principal.workspace_id,
        agent_id: req.agent_id.unwrap_or_else(|| state.next_id("agt")),
        name: req.name,
        version: 1,
        provider,
        model,
        harness: req.harness,
        spec: req.spec,
        created_at_ms: now,
        updated_at_ms: now,
    };
    match state.storage.create_agent(agent).await {
        Ok(created) => (StatusCode::CREATED, Json(created)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn list_agents(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_agents(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn get_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(agent_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .get_agent(&principal.workspace_id, &agent_id)
        .await
    {
        Ok(Some(a)) => Json(a).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "agent not found"),
        Err(e) => map_storage_err(e),
    }
}

async fn create_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateSessionRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let agent = match state
        .storage
        .get_agent(&principal.workspace_id, &req.agent_id)
        .await
    {
        Ok(Some(a)) => a,
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "agent_not_found",
                format!("agent `{}` not found", req.agent_id),
            );
        }
        Err(e) => return map_storage_err(e),
    };
    let now = state.now_ms();
    let session_id = req.session_id.unwrap_or_else(|| state.next_id("sess"));
    // Freeze merged `agent.spec.mcp_servers` + `session.config.mcp_servers` (session overrides same name).
    let merged_mcp_servers = merge_mcp_server_configs(
        agent.spec.get("mcp_servers").and_then(|v| v.as_array()),
        req.config.get("mcp_servers").and_then(|v| v.as_array()),
    );
    let mut frozen_config = if req.config.is_null() {
        serde_json::json!({})
    } else {
        req.config
    };
    if !merged_mcp_servers.is_empty()
        && let Some(obj) = frozen_config.as_object_mut()
    {
        obj.insert(
            "mcp_servers".to_string(),
            serde_json::Value::Array(merged_mcp_servers.clone()),
        );
    }
    let session = SessionRecord {
        workspace_id: principal.workspace_id.clone(),
        session_id: session_id.clone(),
        agent_id: agent.agent_id,
        agent_version: req.agent_version.unwrap_or(agent.version),
        config: frozen_config,
        status: "idle".to_string(),
        created_at_ms: now,
        updated_at_ms: now,
    };
    let created = match state.storage.create_session(session).await {
        Ok(s) => s,
        Err(e) => return map_storage_err(e),
    };
    let main_key = ThreadKey::new(&principal.workspace_id, &session_id, "main");
    if let Err(e) = state.storage.ensure_thread(&main_key, now).await {
        return map_storage_err(e);
    }

    // Non-blocking MCP Bond warmup registration via narrow `McpBondPort` (returns 201 immediately).
    if let Some(mcp_port) = &state.mcp_port
        && !merged_mcp_servers.is_empty()
        && mcp_port
            .register_session_servers_pending(&main_key, &merged_mcp_servers, now)
            .await
    {
        state.mcp_wake.notify_one();
    }

    (StatusCode::CREATED, Json(created)).into_response()
}

fn mcp_server_entry_name(entry: &serde_json::Value) -> Option<&str> {
    entry
        .as_str()
        .or_else(|| entry.get("name").and_then(|v| v.as_str()))
}

fn merge_mcp_server_configs(
    agent_servers: Option<&Vec<serde_json::Value>>,
    session_servers: Option<&Vec<serde_json::Value>>,
) -> Vec<serde_json::Value> {
    let mut merged: Vec<serde_json::Value> = Vec::new();
    let mut index_by_name: std::collections::BTreeMap<String, usize> =
        std::collections::BTreeMap::new();
    for entry in agent_servers.into_iter().flatten() {
        if let Some(name) = mcp_server_entry_name(entry) {
            index_by_name.insert(name.to_string(), merged.len());
            merged.push(entry.clone());
        }
    }
    for entry in session_servers.into_iter().flatten() {
        if let Some(name) = mcp_server_entry_name(entry) {
            if let Some(&pos) = index_by_name.get(name) {
                merged[pos] = entry.clone();
            } else {
                index_by_name.insert(name.to_string(), merged.len());
                merged.push(entry.clone());
            }
        }
    }
    merged
}

async fn list_sessions(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_sessions(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn get_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .get_session(&principal.workspace_id, &session_id)
        .await
    {
        Ok(Some(s)) => Json(s).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "session not found"),
        Err(e) => map_storage_err(e),
    }
}

async fn append_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(req): Json<AppendEventsRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.events.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "events array cannot be empty",
        );
    }

    let path = format!("/v1/sessions/{session_id}/events");
    let idem_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let req_json = serde_json::to_value(&req).unwrap_or(serde_json::Value::Null);
    let req_hash = HttpIdempotencyStore::fingerprint(&req_json);

    if let Some(ref key) = idem_key {
        match state
            .idempotency
            .lookup(&principal.workspace_id, "POST", &path, key, &req_hash)
            .await
        {
            IdemLookup::Replay(cached) => {
                let mut res = (cached.status, Json(cached.body)).into_response();
                res.headers_mut()
                    .insert("idempotency-replayed", HeaderValue::from_static("true"));
                return res;
            }
            IdemLookup::Conflict => {
                return json_error(
                    StatusCode::CONFLICT,
                    "idempotency_key_conflict",
                    "Idempotency-Key was previously used with a different request payload",
                );
            }
            IdemLookup::Miss => {}
        }
    }

    if state
        .storage
        .get_session(&principal.workspace_id, &session_id)
        .await
        .ok()
        .flatten()
        .is_none()
    {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    }

    let key = ThreadKey::new(&principal.workspace_id, &session_id, &req.thread_id);
    let now = state.now_ms();
    if let Ok(existing_head) = state.storage.read_head(&key).await
        && existing_head.phase == "archived"
    {
        return json_error(
            StatusCode::CONFLICT,
            "thread_archived",
            format!("cannot append events to archived thread `{}`", req.thread_id),
        );
    }
    if let Err(e) = state.storage.ensure_thread(&key, now).await {
        return map_storage_err(e);
    }

    let raw_inputs: Vec<NewEventInput> = req
        .events
        .into_iter()
        .map(|ev| {
            let is_user_input = ev.event_type.starts_with("user.");
            NewEventInput {
                event_id: ev.event_id.unwrap_or_else(|| state.next_id("sevt")),
                event_type: ev.event_type,
                dedupe_key: ev.dedupe_key,
                payload: ev.payload,
                is_user_input,
                created_at_ms: now,
            }
        })
        .collect();

    // Optional Northbound OSS-First Claim-Check: offload oversized payloads to OSS (Zstd) BEFORE
    // Southbound DB CAS so hot SQL strictly stores compact envelopes + `blob_ref` pointers.
    let inputs = if state.claim_check_threshold_bytes.is_some() {
        match state
            .tiering_service()
            .externalize_new_events(&key, &raw_inputs)
            .await
        {
            Ok((compact, _)) => compact,
            Err(e) => return map_storage_err(e),
        }
    } else {
        raw_inputs.clone()
    };

    // CAS retry loop (up to 4 attempts on concurrent thread_seq race)
    for _ in 0..4 {
        let head = match state.storage.read_head(&key).await {
            Ok(h) => h,
            Err(e) => return map_storage_err(e),
        };
        match state
            .storage
            .append_user_events(&key, head.applied_seq, &inputs, now)
            .await
        {
            Ok((next_head, committed)) => {
                // Live SSE doorbell receives lossless payloads straight from RAM (0 extra OSS GETs).
                let mut live_events = committed.clone();
                for ev in &mut live_events {
                    if let Some(orig) = raw_inputs.iter().find(|r| r.event_id == ev.event_id) {
                        ev.payload = orig.payload.clone();
                    }
                }
                state.doorbell.publish(&live_events).await;
                state.controller_wake.notify_one();
                let resp = AppendEventsResponse {
                    head: next_head,
                    events: committed,
                };
                let resp_json = serde_json::to_value(&resp).unwrap_or(serde_json::Value::Null);
                if let Some(ref ik) = idem_key {
                    state
                        .idempotency
                        .store(
                            &principal.workspace_id,
                            "POST",
                            &path,
                            ik,
                            req_hash,
                            StatusCode::CREATED,
                            resp_json.clone(),
                        )
                        .await;
                }
                return (StatusCode::CREATED, Json(resp_json)).into_response();
            }
            Err(StorageError::CasConflict { .. }) => continue,
            Err(e) => return map_storage_err(e),
        }
    }

    json_error(
        StatusCode::CONFLICT,
        "cas_conflict",
        "concurrent writes exhausted CAS retries",
    )
}

#[derive(Debug, Default, Deserialize)]
struct CompactSessionRequest {
    #[serde(default = "default_thread_id")]
    thread_id: String,
    #[serde(default)]
    reason: Option<String>,
}

async fn compact_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    body: Option<Json<CompactSessionRequest>>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if state
        .storage
        .get_session(&principal.workspace_id, &session_id)
        .await
        .ok()
        .flatten()
        .is_none()
    {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    }
    let req = body.map(|Json(r)| r).unwrap_or_else(|| CompactSessionRequest {
        thread_id: default_thread_id(),
        reason: None,
    });
    let key = ThreadKey::new(&principal.workspace_id, &session_id, &req.thread_id);
    let now = state.now_ms();
    if let Ok(existing_head) = state.storage.read_head(&key).await
        && existing_head.phase == "archived"
    {
        return json_error(
            StatusCode::CONFLICT,
            "thread_archived",
            format!("cannot append events to archived thread `{}`", req.thread_id),
        );
    }
    if let Err(e) = state.storage.ensure_thread(&key, now).await {
        return map_storage_err(e);
    }

    let input = NewEventInput {
        event_id: state.next_id("sevt"),
        event_type: "user.compact".to_string(),
        dedupe_key: None,
        payload: serde_json::json!({
            "reason": req.reason.unwrap_or_else(|| "explicit_api_compact".to_string())
        }),
        is_user_input: true,
        created_at_ms: now,
    };
    for _ in 0..4 {
        let head = match state.storage.read_head(&key).await {
            Ok(h) => h,
            Err(e) => return map_storage_err(e),
        };
        match state
            .storage
            .append_user_events(&key, head.applied_seq, &[input.clone()], now)
            .await
        {
            Ok((next_head, committed)) => {
                state.doorbell.publish(&committed).await;
                state.controller_wake.notify_one();
                return (
                    StatusCode::ACCEPTED,
                    Json(AppendEventsResponse {
                        head: next_head,
                        events: committed,
                    }),
                )
                    .into_response();
            }
            Err(StorageError::CasConflict { .. }) => continue,
            Err(e) => return map_storage_err(e),
        }
    }
    json_error(
        StatusCode::CONFLICT,
        "cas_conflict",
        "concurrent writes exhausted CAS retries",
    )
}

#[derive(Debug, Deserialize)]
struct ListEventsQuery {
    /// CMA-compatible opaque pagination cursor (`oma_p1_...`); server is authoritative.
    page: Option<String>,
    /// Maximum number of events per page (1..=1000, defaults to 1000).
    limit: Option<usize>,
    /// Chronological order (`asc` default, or `desc`).
    order: Option<String>,
    /// Optional comma-separated event type filter (e.g. `types=agent.message,user.message`).
    types: Option<String>,
    /// Single-thread convenience filter (`thread_id` + `after_seq`).
    thread_id: Option<String>,
    after_seq: Option<u64>,
    /// Northbound Claim-Check hydration toggle (default `true` = lossless; `false` = compact preview + `blob_ref`).
    hydrate_blobs: Option<bool>,
}

/// Resolves the optional Northbound OSS-First Claim-Check byte threshold from `OPENMA_CLAIM_CHECK_BYTES`.
/// Defaults to `Some(DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES)` (8 KiB); `0`/`false`/`off` disables it.
pub fn resolve_claim_check_threshold_from_env() -> Option<usize> {
    match std::env::var("OPENMA_CLAIM_CHECK_BYTES") {
        Ok(raw) => {
            let norm = raw.trim().to_ascii_lowercase();
            if matches!(norm.as_str(), "0" | "false" | "no" | "off" | "disabled") {
                return None;
            }
            norm.parse::<usize>()
                .ok()
                .filter(|&n| n > 0)
                .or(Some(DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES))
        }
        Err(_) => Some(DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES),
    }
}

fn parse_opaque_page(page: Option<&str>) -> Result<SessionWatermarkVector, Response> {
    let Some(p) = page.filter(|s| !s.trim().is_empty()) else {
        return Ok(SessionWatermarkVector::default());
    };
    SessionWatermarkVector::decode_opaque_page(p).map_err(|e| {
        json_error(
            StatusCode::BAD_REQUEST,
            "invalid_page",
            format!("invalid opaque page cursor: {e}"),
        )
    })
}

fn parse_type_filter(raw: Option<&str>) -> Option<std::collections::BTreeSet<String>> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    let set: std::collections::BTreeSet<String> = s
        .split(',')
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    if set.is_empty() { None } else { Some(set) }
}

fn format_cma_events_page(
    mut events: Vec<SessionEventRecord>,
    base_wm: &SessionWatermarkVector,
    limit: Option<usize>,
    order: Option<&str>,
    types_raw: Option<&str>,
) -> Response {
    if let Some(allowed) = parse_type_filter(types_raw) {
        events.retain(|ev| allowed.contains(&ev.event_type));
    }
    if matches!(order, Some(o) if o.eq_ignore_ascii_case("desc")) {
        events.reverse();
    }
    let eff_limit = limit.unwrap_or(1000).clamp(1, 1000);
    let has_more = events.len() > eff_limit;
    if has_more {
        events.truncate(eff_limit);
    }

    let mut next_wm = base_wm.clone();
    for ev in &events {
        let _ = next_wm.advance(&ev.thread_id, ev.thread_seq);
    }
    let cursor = next_wm.encode_opaque_page();

    let mut body = serde_json::Map::new();
    body.insert(
        "data".to_string(),
        serde_json::to_value(&events).unwrap_or(serde_json::Value::Array(Vec::new())),
    );
    body.insert("has_more".to_string(), serde_json::Value::Bool(has_more));
    body.insert("cursor".to_string(), serde_json::Value::String(cursor.clone()));
    if has_more {
        body.insert("next_page".to_string(), serde_json::Value::String(cursor));
    }
    Json(serde_json::Value::Object(body)).into_response()
}

async fn list_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Query(query): Query<ListEventsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let filter_vec: Option<Vec<String>> =
        parse_type_filter(query.types.as_deref()).map(|set| set.into_iter().collect());
    let hydrate_blobs = query.hydrate_blobs.unwrap_or(true);
    let tiering = state.tiering_service();

    if let Some(thread_id) = query.thread_id {
        let after_seq = query.after_seq.unwrap_or(0);
        let key = ThreadKey::new(&principal.workspace_id, &session_id, &thread_id);
        let mut base_wm = SessionWatermarkVector::default();
        if after_seq > 0 {
            let _ = base_wm.advance(&thread_id, after_seq);
        }
        return match tiering
            .read_thread_events_tiered_with_options(
                &key,
                after_seq,
                filter_vec.as_deref(),
                hydrate_blobs,
            )
            .await
        {
            Ok(out) => format_cma_events_page(
                out.events,
                &base_wm,
                query.limit,
                query.order.as_deref(),
                query.types.as_deref(),
            ),
            Err(StorageError::NotFound(_)) => format_cma_events_page(
                Vec::new(),
                &base_wm,
                query.limit,
                query.order.as_deref(),
                query.types.as_deref(),
            ),
            Err(e) => map_storage_err(e),
        };
    }
    let wm = match parse_opaque_page(query.page.as_deref()) {
        Ok(w) => w,
        Err(r) => return r,
    };
    match tiering
        .read_session_delta_tiered_with_options(
            &principal.workspace_id,
            &session_id,
            &wm,
            filter_vec.as_deref(),
            hydrate_blobs,
        )
        .await
    {
        Ok(out) => format_cma_events_page(
            out.events,
            &wm,
            query.limit,
            query.order.as_deref(),
            query.types.as_deref(),
        ),
        Err(e) => map_storage_err(e),
    }
}

async fn list_thread_events_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((session_id, thread_id)): Path<(String, String)>,
    Query(query): Query<ListEventsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let wm = match parse_opaque_page(query.page.as_deref()) {
        Ok(w) => w,
        Err(r) => return r,
    };
    let after_seq = query.after_seq.unwrap_or_else(|| wm.seq_for(&thread_id));
    let key = ThreadKey::new(&principal.workspace_id, &session_id, &thread_id);
    let filter_vec: Option<Vec<String>> =
        parse_type_filter(query.types.as_deref()).map(|set| set.into_iter().collect());
    let hydrate_blobs = query.hydrate_blobs.unwrap_or(true);
    match state
        .tiering_service()
        .read_thread_events_tiered_with_options(
            &key,
            after_seq,
            filter_vec.as_deref(),
            hydrate_blobs,
        )
        .await
    {
        Ok(out) => format_cma_events_page(
            out.events,
            &wm,
            query.limit,
            query.order.as_deref(),
            query.types.as_deref(),
        ),
        Err(StorageError::NotFound(_)) => format_cma_events_page(
            Vec::new(),
            &wm,
            query.limit,
            query.order.as_deref(),
            query.types.as_deref(),
        ),
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Default, Deserialize)]
struct OffloadThreadRequest {
    /// `"active"` (default: `archived_seq <= base_seq`) or `"freeze"` (dormant full freeze -> 0 hot rows).
    #[serde(default)]
    mode: Option<String>,
}

async fn offload_thread_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((session_id, thread_id)): Path<(String, String)>,
    body: Option<Json<OffloadThreadRequest>>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mode = body
        .and_then(|Json(r)| r.mode)
        .unwrap_or_else(|| "active".to_string())
        .trim()
        .to_ascii_lowercase();
    let key = ThreadKey::new(&principal.workspace_id, &session_id, &thread_id);
    let now = state.now_ms();
    let operation = match mode.as_str() {
        "freeze" | "dormant" | "dormant_freeze" => {
            openma_core::pomdp::tiering::TieringOperation::DormantFullFreeze
        }
        "active" | "prefix" | "" => {
            openma_core::pomdp::tiering::TieringOperation::ActivePrefixOffload
        }
        other => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_offload_mode",
                format!("unsupported offload mode `{other}`; expected `active` or `freeze`"),
            );
        }
    };
    let outcome = offload_thread_via_ilvm(
        state.storage.clone(),
        state.blob_store.clone(),
        state.manifest_cache.clone(),
        key.clone(),
        operation,
        now,
    )
    .await;
    match outcome {
        Ok(Some(out)) => Json(serde_json::json!({
            "offloaded": true,
            "operation": out.operation,
            "encoding": out.encoding,
            "compressed_size_bytes": out.compressed_size_bytes,
            "uncompressed_size_bytes": out.uncompressed_size_bytes,
            "frame_count": out.frame_count,
            "archived_from_seq": out.archived_from_seq,
            "archived_to_seq": out.archived_to_seq,
            "archived_events": out.archived_events,
            "segment_blob_key": out.segment_blob_key,
            "manifest_blob_key": out.manifest_blob_key,
            "gc_deleted_rows": out.gc_deleted_rows,
            "head": out.head,
        }))
        .into_response(),
        Ok(None) => {
            let head = state.storage.read_head(&key).await.ok();
            Json(serde_json::json!({
                "offloaded": false,
                "head": head,
            }))
            .into_response()
        }
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Default, Deserialize)]
struct TieringSweepRequest {
    #[serde(default)]
    idle_after_ms: Option<i64>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn sweep_dormant_threads_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<TieringSweepRequest>>,
) -> Response {
    let _principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let req = body.map(|Json(r)| r).unwrap_or_default();
    let idle_after_ms = req.idle_after_ms.unwrap_or(3_600_000).max(0);
    let limit = req.limit.unwrap_or(32).clamp(1, 256);
    let now = state.now_ms();
    match sweep_dormant_threads_via_ilvm(
        state.storage.clone(),
        state.blob_store.clone(),
        state.manifest_cache.clone(),
        now.saturating_sub(idle_after_ms),
        now,
        limit,
    )
    .await
    {
        Ok(outcomes) => {
            let items: Vec<serde_json::Value> = outcomes
                .into_iter()
                .map(|o| {
                    serde_json::json!({
                        "session_id": o.head.session_id,
                        "thread_id": o.head.thread_id,
                        "archived_from_seq": o.archived_from_seq,
                        "archived_to_seq": o.archived_to_seq,
                        "gc_deleted_rows": o.gc_deleted_rows,
                        "manifest_blob_key": o.manifest_blob_key,
                    })
                })
                .collect();
            Json(serde_json::json!({
                "frozen_count": items.len(),
                "frozen": items,
            }))
            .into_response()
        }
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Default, Deserialize)]
struct ListThreadsQuery {
    #[serde(default)]
    include_archived: bool,
}

async fn list_session_threads_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Query(query): Query<ListThreadsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if state
        .storage
        .get_session(&principal.workspace_id, &session_id)
        .await
        .ok()
        .flatten()
        .is_none()
    {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    }
    match state
        .storage
        .list_session_threads(&principal.workspace_id, &session_id)
        .await
    {
        Ok(mut heads) => {
            if !query.include_archived {
                heads.retain(|h| h.phase != "archived");
            }
            Json(serde_json::json!({ "data": heads })).into_response()
        }
        Err(e) => map_storage_err(e),
    }
}

async fn get_session_outcomes_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if state
        .storage
        .get_session(&principal.workspace_id, &session_id)
        .await
        .ok()
        .flatten()
        .is_none()
    {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    }
    let key = ThreadKey::new(&principal.workspace_id, &session_id, "main");
    let events = match state.storage.list_thread_events(&key, 0).await {
        Ok(evs) => evs,
        Err(StorageError::NotFound(_)) => Vec::new(),
        Err(e) => return map_storage_err(e),
    };
    let summary = openma_core::pomdp::summarize_session_outcomes(&events);
    Json(summary).into_response()
}

async fn archive_thread_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((session_id, thread_id)): Path<(String, String)>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if let Err(msg) = openma_core::pomdp::validate_thread_archive(&thread_id) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request", msg);
    }
    let key = ThreadKey::new(&principal.workspace_id, &session_id, thread_id);
    match state.storage.archive_thread(&key, state.now_ms()).await {
        Ok(head) => Json(head).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn get_thread_head(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((session_id, thread_id)): Path<(String, String)>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let key = ThreadKey::new(&principal.workspace_id, &session_id, thread_id);
    match state.storage.read_head(&key).await {
        Ok(head) => Json(head).into_response(),
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Default)]
struct ParsedStreamQuery {
    /// CMA-compatible opaque cursor to drain from before tailing live events.
    page: Option<String>,
    /// Set `replay=0` to skip existing history and emit only events committed after connect;
    /// default (`replay=1` / omitted) drains from `page` (or seq 0) with zero gaps.
    replay: Option<u8>,
    /// Official CMA opt-in live streaming preview kinds (`event_deltas[]=agent.message`,
    /// `event_deltas[]=agent.thinking`). When empty, no ephemeral preview frames are emitted.
    event_deltas: std::collections::BTreeSet<CmaDeltaStreamKind>,
}

fn percent_decode_query_component(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex_pair = &input[i + 1..i + 3];
                if let Ok(byte) = u8::from_str_radix(hex_pair, 16) {
                    out.push(byte);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_stream_query(raw: Option<&str>) -> Result<ParsedStreamQuery, Response> {
    let mut parsed = ParsedStreamQuery::default();
    let Some(qs) = raw.filter(|s| !s.trim().is_empty()) else {
        return Ok(parsed);
    };
    for pair in qs.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
        let key = percent_decode_query_component(raw_k);
        let val = percent_decode_query_component(raw_v);
        match key.as_str() {
            "page" => {
                if !val.trim().is_empty() {
                    parsed.page = Some(val);
                }
            }
            "replay" => {
                let v = val.trim().parse::<u8>().map_err(|_| {
                    json_error(
                        StatusCode::BAD_REQUEST,
                        "invalid_request",
                        format!("Invalid request field replay: expected 0 or 1, got '{val}'"),
                    )
                })?;
                parsed.replay = Some(v);
            }
            "event_deltas[]" | "event_deltas" => {
                for item in val.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    let kind = CmaDeltaStreamKind::parse(item).ok_or_else(|| {
                        json_error(
                            StatusCode::BAD_REQUEST,
                            "invalid_request",
                            format!(
                                "Invalid request field event_deltas: unsupported delta type '{item}' (expected 'agent.message' or 'agent.thinking')"
                            ),
                        )
                    })?;
                    parsed.event_deltas.insert(kind);
                }
            }
            _ => {}
        }
    }
    Ok(parsed)
}

struct SseResyncState {
    storage: Arc<dyn StoragePort>,
    workspace_id: String,
    session_id: String,
    thread_filter: Option<String>,
    event_deltas: std::collections::BTreeSet<CmaDeltaStreamKind>,
    max_epoch_by_thread: std::collections::BTreeMap<String, u64>,
    wm: SessionWatermarkVector,
    rx: broadcast::Receiver<DoorbellFrame>,
    pending: VecDeque<SessionEventRecord>,
}

async fn open_sse_stream(
    state: AppState,
    principal: AuthPrincipal,
    session_id: String,
    thread_filter: Option<String>,
    raw_query: Option<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Response> {
    let query = parse_stream_query(raw_query.as_deref())?;
    let explicit_cursor = query.page.is_some();
    let mut wm = parse_opaque_page(query.page.as_deref())?;
    let drain_backlog = explicit_cursor || query.replay.unwrap_or(1) != 0;

    // Subscribe to volatile broadcast doorbell BEFORE querying storage so zero events are lost.
    let rx = state
        .doorbell
        .subscribe(&principal.workspace_id, &session_id)
        .await;
    let existing = state
        .tiering_service()
        .read_session_delta_tiered(&principal.workspace_id, &session_id, &wm, None)
        .await
        .map(|o| o.events)
        .map_err(map_storage_err)?;

    let mut pending = VecDeque::new();
    let mut max_epoch_by_thread = std::collections::BTreeMap::new();
    for ev in existing {
        if let Some(ref tid) = thread_filter
            && &ev.thread_id != tid
        {
            continue;
        }
        if let Some(ep) = ev.payload.get("epoch").and_then(|v| v.as_u64()) {
            let entry = max_epoch_by_thread.entry(ev.thread_id.clone()).or_insert(0);
            if ep > *entry {
                *entry = ep;
            }
        }
        let _ = wm.advance(&ev.thread_id, ev.thread_seq);
        if drain_backlog {
            pending.push_back(ev);
        }
    }

    let unfold_state = SseResyncState {
        storage: state.storage.clone(),
        workspace_id: principal.workspace_id,
        session_id,
        thread_filter,
        event_deltas: query.event_deltas,
        max_epoch_by_thread,
        wm,
        rx,
        pending,
    };

    // Gap-free SSE stream: drains pending backlog cleanly, streams live doorbell frames in strict
    // FIFO order (filtering opt-in epoch-fenced CMA `event_start`/`event_delta` previews), and on
    // `RecvError::Lagged` automatically resyncs missed canonical deltas from authoritative storage.
    let event_stream = stream::unfold(unfold_state, |mut st| async move {
        loop {
            if let Some(ev) = st.pending.pop_front() {
                if let Ok(sse_ev) = Event::default()
                    .id(ev.event_id.clone())
                    .event(ev.event_type.clone())
                    .json_data(&ev)
                {
                    return Some((Ok(sse_ev), st));
                }
                continue;
            }

            match st.rx.recv().await {
                Ok(DoorbellFrame::Canonical(ev)) => {
                    if let Some(ref tid) = st.thread_filter
                        && &ev.thread_id != tid
                    {
                        continue;
                    }
                    if ev.thread_seq <= st.wm.seq_for(&ev.thread_id) {
                        continue;
                    }
                    if let Some(ep) = ev.payload.get("epoch").and_then(|v| v.as_u64()) {
                        let entry = st
                            .max_epoch_by_thread
                            .entry(ev.thread_id.clone())
                            .or_insert(0);
                        if ep > *entry {
                            *entry = ep;
                        }
                    }
                    let _ = st.wm.advance(&ev.thread_id, ev.thread_seq);
                    if let Ok(sse_ev) = Event::default()
                        .id(ev.event_id.clone())
                        .event(ev.event_type.clone())
                        .json_data(&ev)
                    {
                        return Some((Ok(sse_ev), st));
                    }
                }
                Ok(DoorbellFrame::Ephemeral(frame)) => {
                    if !st.event_deltas.contains(&frame.stream_kind) {
                        continue;
                    }
                    if let Some(ref tid) = st.thread_filter
                        && &frame.thread_id != tid
                    {
                        continue;
                    }
                    // Monotonic lease-epoch execution fence (`SessionExecutionFence`):
                    // drop any stale preview from an evicted controller epoch.
                    let max_ep = st
                        .max_epoch_by_thread
                        .entry(frame.thread_id.clone())
                        .or_insert(0);
                    if frame.epoch < *max_ep {
                        continue;
                    }
                    if frame.epoch > *max_ep {
                        *max_ep = frame.epoch;
                    }
                    // Per CMA contract: ephemeral previews carry no EventLog `id:` and never enter history.
                    if let Ok(sse_ev) = Event::default()
                        .event(frame.sse_event)
                        .json_data(&frame.payload)
                    {
                        return Some((Ok(sse_ev), st));
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_skipped)) => {
                    if let Ok(missed) = st
                        .storage
                        .list_session_delta(&st.workspace_id, &st.session_id, &st.wm)
                        .await
                    {
                        for ev in missed {
                            if let Some(ref tid) = st.thread_filter
                                && &ev.thread_id != tid
                            {
                                continue;
                            }
                            if ev.thread_seq > st.wm.seq_for(&ev.thread_id) {
                                let _ = st.wm.advance(&ev.thread_id, ev.thread_seq);
                                st.pending.push_back(ev);
                            }
                        }
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    });

    Ok(Sse::new(event_stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

async fn stream_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Response> {
    let principal = require_auth(&state, &headers)?;
    open_sse_stream(state, principal, session_id, None, raw_query).await
}

async fn stream_thread_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((session_id, thread_id)): Path<(String, String)>,
    RawQuery(raw_query): RawQuery,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Response> {
    let principal = require_auth(&state, &headers)?;
    open_sse_stream(state, principal, session_id, Some(thread_id), raw_query).await
}

async fn upsert_bond(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateBondRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let now = state.now_ms();
    let bond = BondRecord {
        workspace_id: principal.workspace_id,
        bond_id: req.bond_id.unwrap_or_else(|| state.next_id("bond")),
        kind: req.kind,
        endpoint: req.endpoint,
        config: req.config,
        status: "active".to_string(),
        created_at_ms: now,
        updated_at_ms: now,
    };
    match state.storage.upsert_bond(bond).await {
        Ok(saved) => (StatusCode::CREATED, Json(saved)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn list_bonds(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_bonds(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Deserialize)]
struct CodeModeRunRequest {
    session_id: String,
    #[serde(default = "default_thread_id")]
    thread_id: String,
    run_id: String,
    script: String,
    #[serde(default = "default_code_owner")]
    owner_id: String,
    #[serde(default)]
    expected_epoch: u64,
}

fn default_thread_id() -> String {
    "main".to_string()
}

fn default_code_owner() -> String {
    "openma-host-code-mode".to_string()
}

async fn run_code_mode_step(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CodeModeRunRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Some(port) = &state.code_mode_port else {
        return json_error(
            StatusCode::NOT_IMPLEMENTED,
            "code_mode_bond_unavailable",
            "CodeModeBondPort is not mounted on this host",
        );
    };
    let key = ThreadKey::new(&principal.workspace_id, &req.session_id, &req.thread_id);
    match port
        .run_script_step(
            &key,
            &req.run_id,
            &req.script,
            &req.owner_id,
            req.expected_epoch,
            state.now_ms(),
        )
        .await
    {
        Ok(outcome) => Json(outcome).into_response(),
        Err(msg) => json_error(StatusCode::CONFLICT, "code_mode_error", msg),
    }
}

async fn ingest_matter_inbound(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Some(port) = &state.matter_port else {
        return json_error(
            StatusCode::NOT_IMPLEMENTED,
            "matter_bond_unavailable",
            "MatterBondPort is not mounted on this host",
        );
    };
    match port
        .ingest_inbound(&principal.workspace_id, payload, state.now_ms())
        .await
    {
        Ok(outcome) => {
            if outcome.get("Appended").is_some() {
                state.controller_wake.notify_one();
            }
            (StatusCode::OK, Json(outcome)).into_response()
        }
        Err(msg) => json_error(StatusCode::BAD_REQUEST, "matter_inbound_error", msg),
    }
}

#[derive(Debug, Deserialize)]
struct InvokeServerToolHttpReq {
    #[serde(default)]
    call_id: Option<String>,
    tool_name: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    allowed_hosts: Vec<String>,
    #[serde(default)]
    input: serde_json::Value,
}

async fn invoke_server_tool(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<InvokeServerToolHttpReq>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Some(port) = &state.server_tool_port else {
        return json_error(
            StatusCode::NOT_IMPLEMENTED,
            "server_tool_bond_unavailable",
            "ServerToolBondPort is not mounted on this host",
        );
    };
    let wire_req = openma_core::bonds::ServerToolRequest {
        call_id: req.call_id.unwrap_or_else(|| state.next_id("st")),
        tool_name: req.tool_name,
        workspace_id: principal.workspace_id,
        session_id: req.session_id,
        allowed_hosts: req.allowed_hosts,
        input: req.input,
    };
    let resp = port.invoke(wire_req).await;
    let status = match &resp {
        openma_core::bonds::ServerToolResponse::Ok { .. } => StatusCode::OK,
        openma_core::bonds::ServerToolResponse::Denied { .. } => StatusCode::FORBIDDEN,
        openma_core::bonds::ServerToolResponse::Ambiguous { .. } => StatusCode::GATEWAY_TIMEOUT,
        openma_core::bonds::ServerToolResponse::Failed { .. } => StatusCode::BAD_GATEWAY,
    };
    (status, Json(resp)).into_response()
}

// --- Pure Kernel Vaults & Encrypted Credentials API (`INV-SEC3`, `INV-L9`) ---

async fn create_vault(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateVaultRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.name.trim().is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "vault name cannot be empty",
        );
    }
    let now = state.now_ms();
    let vault = VaultRecord {
        workspace_id: principal.workspace_id,
        vault_id: req.vault_id.unwrap_or_else(|| state.next_id("vlt")),
        name: req.name,
        created_at_ms: now,
        updated_at_ms: now,
    };
    match state.storage.create_vault(vault).await {
        Ok(created) => (StatusCode::CREATED, Json(created)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn list_vaults(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_vaults(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn upsert_credential(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(vault_id): Path<String>,
    Json(req): Json<UpsertCredentialRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let cred_id = req.credential_id.unwrap_or_else(|| state.next_id("cred"));
    let now = state.now_ms();
    let (summary, was_rotation) = match state
        .vault
        .seal_and_upsert_credential(
            &principal.workspace_id,
            &vault_id,
            &cred_id,
            &req.kind,
            &req.display_name,
            &req.secret,
            now,
        )
        .await
    {
        Ok(res) => res,
        Err(VaultServiceError::NotFound(m)) => {
            return json_error(StatusCode::NOT_FOUND, "vault_not_found", m);
        }
        Err(VaultServiceError::InvalidInput(m)) => {
            return json_error(StatusCode::BAD_REQUEST, "invalid_credential", m);
        }
        Err(VaultServiceError::Crypto(e)) => {
            return json_error(StatusCode::BAD_REQUEST, "vault_crypto_error", e.to_string());
        }
        Err(VaultServiceError::Storage(e)) => return map_storage_err(e),
    };

    // Automatic MCP Bond cache invalidation on credential creation or rotation (`INV-SEC3`, `INV-L9`)!
    let _invalidated =
        invalidate_bound_mcp_servers(&state, &principal.workspace_id, &vault_id, &cred_id, now)
            .await;

    let status = if was_rotation {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    // Strictly returns `CredentialSummary`: NEVER echoes ciphertext or plaintext secret!
    (status, Json(summary)).into_response()
}

async fn list_credentials(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(vault_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if state
        .storage
        .get_vault(&principal.workspace_id, &vault_id)
        .await
        .ok()
        .flatten()
        .is_none()
    {
        return json_error(StatusCode::NOT_FOUND, "vault_not_found", "vault not found");
    }
    match state
        .storage
        .list_credentials(&principal.workspace_id, &vault_id)
        .await
    {
        Ok(items) => {
            let summaries: Vec<CredentialSummary> =
                items.into_iter().map(CredentialSummary::from).collect();
            Json(serde_json::json!({ "data": summaries })).into_response()
        }
        Err(e) => map_storage_err(e),
    }
}

async fn delete_credential(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((vault_id, credential_id)): Path<(String, String)>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let _ = verify_vault_lifecycle_rv(VaultLifecycleOp::RevokeAndInvalidate);
    let deleted = match state
        .storage
        .delete_credential(&principal.workspace_id, &vault_id, &credential_id)
        .await
    {
        Ok(d) => d,
        Err(e) => return map_storage_err(e),
    };
    if !deleted {
        return json_error(
            StatusCode::NOT_FOUND,
            "credential_not_found",
            "credential not found",
        );
    }
    let now = state.now_ms();
    let invalidated = invalidate_bound_mcp_servers(
        &state,
        &principal.workspace_id,
        &vault_id,
        &credential_id,
        now,
    )
    .await;
    Json(serde_json::json!({
        "deleted": true,
        "vault_id": vault_id,
        "credential_id": credential_id,
        "mcp_servers_invalidated": invalidated
    }))
    .into_response()
}

async fn invalidate_bound_mcp_servers(
    state: &AppState,
    workspace_id: &str,
    vault_id: &str,
    credential_id: &str,
    now_ms: i64,
) -> usize {
    let Some(mcp_port) = &state.mcp_port else {
        return 0;
    };
    let Ok(sessions) = state.storage.list_sessions(workspace_id).await else {
        return 0;
    };
    let mut invalidated = 0usize;
    for sess in sessions {
        let Some(servers) = sess.config.get("mcp_servers").and_then(|v| v.as_array()) else {
            continue;
        };
        for entry in servers {
            let Some(server_name) = entry.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            let vref = entry
                .get("transport")
                .and_then(|t| t.get("vault_ref"))
                .or_else(|| entry.get("vault_ref"));
            let Some(vref) = vref else {
                continue;
            };
            if vref.get("vault_id").and_then(|v| v.as_str()) == Some(vault_id)
                && vref.get("credential_id").and_then(|v| v.as_str()) == Some(credential_id)
            {
                let route = entry
                    .get("route")
                    .and_then(|v| v.as_str())
                    .unwrap_or("cloud");
                if mcp_port
                    .invalidate_credentials(
                        workspace_id,
                        &sess.session_id,
                        route,
                        server_name,
                        now_ms,
                    )
                    .await
                {
                    invalidated += 1;
                }
            }
        }
    }
    if invalidated > 0 {
        state.mcp_wake.notify_one();
    }
    invalidated
}

// --- Pure Kernel Tables #9-#11 (`skills`, `skill_versions`, `files`) ---

const KERNEL_BLOB_KV_NAMESPACE: &str = "kernel_blob";

fn sha256_hex_bytes(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

async fn upsert_skill(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpsertSkillRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.name.trim().is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "skill name cannot be empty",
        );
    }
    let skill_id = req.skill_id.unwrap_or_else(|| state.next_id("sk"));
    let sha = sha256_hex_bytes(req.content.as_bytes());
    let blob_key = format!("{}/skills/{sha}", principal.workspace_id);
    if let Err(e) = state
        .blob_store
        .put_blob(&blob_key, req.content.as_bytes().to_vec(), &sha)
        .await
    {
        return map_storage_err(e);
    }
    let now = state.now_ms();
    match state
        .storage
        .upsert_skill_version(
            &principal.workspace_id,
            &skill_id,
            &req.name,
            &blob_key,
            &sha,
            now,
        )
        .await
    {
        Ok((skill, version)) => {
            let status = if version.version == 1 {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (
                status,
                Json(serde_json::json!({ "skill": skill, "version": version })),
            )
                .into_response()
        }
        Err(e) => map_storage_err(e),
    }
}

async fn list_skills(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_skills(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn list_skill_versions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(skill_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .list_skill_versions(&principal.workspace_id, &skill_id)
        .await
    {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn create_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateFileRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.filename.trim().is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "filename cannot be empty",
        );
    }
    let sha = sha256_hex_bytes(req.content.as_bytes());
    let blob_key = format!("{}/files/{sha}", principal.workspace_id);
    if let Err(e) = state
        .blob_store
        .put_blob(&blob_key, req.content.as_bytes().to_vec(), &sha)
        .await
    {
        return map_storage_err(e);
    }
    let file = FileRecord {
        workspace_id: principal.workspace_id,
        file_id: req.file_id.unwrap_or_else(|| state.next_id("file")),
        filename: req.filename,
        mime_type: req.mime_type,
        size_bytes: req.content.len() as u64,
        blob_key,
        sha256: sha,
        created_at_ms: state.now_ms(),
    };
    match state.storage.create_file(file).await {
        Ok(created) => (StatusCode::CREATED, Json(created)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn list_files(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_files(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Deserialize)]
struct GetFileQuery {
    #[serde(default)]
    include_content: bool,
}

async fn get_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(file_id): Path<String>,
    Query(query): Query<GetFileQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .get_file(&principal.workspace_id, &file_id)
        .await
    {
        Ok(Some(file)) => {
            if !query.include_content {
                return Json(file).into_response();
            }
            let blob_bytes = state
                .blob_store
                .get_blob(&file.blob_key)
                .await
                .ok()
                .flatten();
            let content = if let Some(bytes) = blob_bytes {
                String::from_utf8(bytes).ok()
            } else {
                // Backward-compatible fallback for legacy kv_entries-stored blobs
                let kv_key = format!("{}:file:{}", principal.workspace_id, file.sha256);
                state
                    .storage
                    .get_kv(KERNEL_BLOB_KV_NAMESPACE, &kv_key, state.now_ms())
                    .await
                    .ok()
                    .flatten()
                    .and_then(|v| v.get("content").and_then(|c| c.as_str()).map(str::to_string))
            };
            Json(serde_json::json!({ "file": file, "content": content })).into_response()
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "file not found"),
        Err(e) => map_storage_err(e),
    }
}

// --- Pure Kernel Tables #12-#14 (`memory_stores`, `memories`, `memory_versions`, INV-S12) ---

async fn create_memory_store(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateMemoryStoreRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if req.name.trim().is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "memory store name cannot be empty",
        );
    }
    let now = state.now_ms();
    let store = MemoryStoreRecord {
        workspace_id: principal.workspace_id,
        store_id: req.store_id.unwrap_or_else(|| state.next_id("ms")),
        name: req.name,
        description: req.description,
        created_at_ms: now,
        updated_at_ms: now,
    };
    match state.storage.create_memory_store(store).await {
        Ok(created) => (StatusCode::CREATED, Json(created)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn list_memory_stores(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .list_memory_stores(&principal.workspace_id)
        .await
    {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn write_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(store_id): Path<String>,
    Json(req): Json<WriteMemoryRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if state
        .storage
        .get_memory_store(&principal.workspace_id, &store_id)
        .await
        .ok()
        .flatten()
        .is_none()
    {
        return json_error(
            StatusCode::NOT_FOUND,
            "memory_store_not_found",
            "memory store not found",
        );
    }
    let path = match normalize_memory_path(&req.path) {
        Ok(p) => p,
        Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_memory_path", msg),
    };
    let _ = verify_memory_audit_rv(MemoryAuditOp::WriteVersion);
    let sha = sha256_hex_bytes(req.content.as_bytes());
    let mem_id = state.next_id("mem");
    let ver_id = state.next_id("mver");
    match state
        .storage
        .write_memory_cas(
            &principal.workspace_id,
            &store_id,
            &mem_id,
            &path,
            req.expected_version,
            &ver_id,
            &req.content,
            &sha,
            state.now_ms(),
        )
        .await
    {
        Ok((memory, version)) => {
            let status = if memory.version == 1 {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (
                status,
                Json(serde_json::json!({ "memory": memory, "version": version })),
            )
                .into_response()
        }
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Deserialize)]
struct ListMemoriesQuery {
    path: Option<String>,
}

async fn list_or_get_memories(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(store_id): Path<String>,
    Query(query): Query<ListMemoriesQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if let Some(raw_path) = query.path {
        let path = match normalize_memory_path(&raw_path) {
            Ok(p) => p,
            Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_memory_path", msg),
        };
        return match state
            .storage
            .get_memory_by_path(&principal.workspace_id, &store_id, &path)
            .await
        {
            Ok(Some((memory, head_version))) => {
                Json(serde_json::json!({ "memory": memory, "head_version": head_version }))
                    .into_response()
            }
            Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "memory path not found"),
            Err(e) => map_storage_err(e),
        };
    }
    match state
        .storage
        .list_memories(&principal.workspace_id, &store_id)
        .await
    {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn list_memory_versions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((store_id, memory_id)): Path<(String, String)>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .list_memory_versions(&principal.workspace_id, &store_id, &memory_id)
        .await
    {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

async fn redact_memory_version(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((store_id, version_id)): Path<(String, String)>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let _ = verify_memory_audit_rv(MemoryAuditOp::RedactHead);
    match state
        .storage
        .redact_memory_version(&principal.workspace_id, &store_id, &version_id, state.now_ms())
        .await
    {
        Ok(Some(rec)) => Json(rec).into_response(),
        Ok(None) => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "memory version not found",
        ),
        Err(e) => map_storage_err(e),
    }
}

// --- Pure Kernel Table #16 (`usage_events`) ---

#[derive(Debug, Deserialize)]
struct UsageQuery {
    session_id: Option<String>,
}

async fn get_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<UsageQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .list_usage_events(&principal.workspace_id, query.session_id.as_deref())
        .await
    {
        Ok(items) => {
            let mut totals = UsageTotals::default();
            for u in &items {
                totals.events_count = totals.events_count.saturating_add(1);
                totals.input_tokens = totals.input_tokens.saturating_add(u.input_tokens);
                totals.output_tokens = totals.output_tokens.saturating_add(u.output_tokens);
                totals.cost_picodollars = totals.cost_picodollars.saturating_add(u.cost_picodollars);
            }
            Json(serde_json::json!({ "data": items, "totals": totals })).into_response()
        }
        Err(e) => map_storage_err(e),
    }
}
