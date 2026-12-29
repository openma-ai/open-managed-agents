//! Agent & Session CRUD routes (`/v1/agents`, `/v1/sessions`).

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::env_layers::{normalize_mount_path, sanitize_repo_url};
use openma_core::llm::{get_compiled_model, query_compiled_models};
use openma_core::pomdp::{TrajectoryFormat, project_session_trajectory};
use openma_core::protocol::{
    AgentRecord, CreateSessionResourceRequest, SessionRecord, SessionResourceRecord,
    UpdateAgentRequest, UpdateSessionRequest,
};
use openma_storage::ThreadKey;
use serde::Deserialize;

use super::{AppState, json_error, map_storage_err, require_auth};

pub(super) async fn create_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(raw): Json<serde_json::Value>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let now = state.now_ms();
    let preset = crate::model_port::resolve_default_llm_preset();
    let name = raw
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Agent")
        .to_string();
    let agent_id = raw
        .get("agent_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.next_id("agt"));
    let req_provider = raw
        .get("provider")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let provider = if req_provider.is_empty() {
        preset.provider
    } else {
        req_provider.to_string()
    };
    // Official Anthropic Managed Agents accepts `model` as string OR `{ id, speed, ... }`
    let (req_model, model_obj_extra) = match raw.get("model") {
        Some(serde_json::Value::String(s)) => (s.trim().to_string(), None),
        Some(serde_json::Value::Object(obj)) => {
            let id = obj
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            (id, Some(serde_json::Value::Object(obj.clone())))
        }
        _ => (String::new(), None),
    };
    let model = if req_model.is_empty() {
        preset.model
    } else {
        req_model
    };
    let harness = raw
        .get("harness")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_string();
    let mut spec = raw.get("spec").cloned().unwrap_or_else(|| serde_json::json!({}));
    if !spec.is_object() {
        spec = serde_json::json!({});
    }
    if let Some(spec_map) = spec.as_object_mut() {
        if let Some(mcfg) = model_obj_extra {
            spec_map.entry("model_config".to_string()).or_insert(mcfg);
        }
        for field in ["system", "description", "tools", "mcp_servers", "skills", "metadata"] {
            if let Some(val) = raw.get(field)
                && !val.is_null()
            {
                spec_map.entry(field.to_string()).or_insert_with(|| val.clone());
            }
        }
    }
    let agent = AgentRecord {
        workspace_id: principal.workspace_id,
        agent_id,
        name,
        version: 1,
        provider,
        model,
        harness,
        spec,
        archived_at_ms: None,
        created_at_ms: now,
        updated_at_ms: now,
    };
    match state.storage.create_agent(agent).await {
        Ok(created) => (StatusCode::CREATED, Json(created)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct IncludeArchivedQuery {
    #[serde(default)]
    include_archived: bool,
}

pub(super) async fn list_agents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<IncludeArchivedQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_agents(&principal.workspace_id).await {
        Ok(items) => {
            let filtered: Vec<AgentRecord> = items
                .into_iter()
                .filter(|a| query.include_archived || a.archived_at_ms.is_none())
                .collect();
            Json(serde_json::json!({ "data": filtered })).into_response()
        }
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn get_agent(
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

pub(super) async fn update_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(agent_id): Path<String>,
    Json(req): Json<UpdateAgentRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state
        .storage
        .update_agent(
            &principal.workspace_id,
            &agent_id,
            req.name.as_deref(),
            req.provider.as_deref(),
            req.model.as_deref(),
            req.harness.as_deref(),
            req.spec,
            state.now_ms(),
        )
        .await
    {
        Ok(Some(updated)) => Json(updated).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "agent not found"),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn list_agent_versions(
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
        Ok(Some(_)) => {}
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "not_found", "agent not found"),
        Err(e) => return map_storage_err(e),
    }
    match state
        .storage
        .list_agent_versions(&principal.workspace_id, &agent_id)
        .await
    {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn archive_agent(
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
        .archive_agent(&principal.workspace_id, &agent_id, state.now_ms())
        .await
    {
        Ok(Some(archived)) => Json(archived).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "agent not found"),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn create_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(raw): Json<serde_json::Value>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    // Accept both canonical `agent_id` and official Anthropic CMA `agent` (string or `{ id, version }`).
    let (agent_id, agent_obj_ver) = if let Some(aid) = raw
        .get("agent_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        (aid.to_string(), None)
    } else {
        match raw.get("agent") {
            Some(serde_json::Value::String(s)) if !s.trim().is_empty() => {
                (s.trim().to_string(), None)
            }
            Some(serde_json::Value::Object(obj)) => {
                let id = obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string();
                let ver = obj.get("version").and_then(|v| v.as_u64());
                (id, ver)
            }
            _ => (String::new(), None),
        }
    };
    if agent_id.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "agent_id (or official CMA agent) is required",
        );
    }
    let req_agent_version = raw
        .get("agent_version")
        .and_then(|v| v.as_u64())
        .or(agent_obj_ver);
    let agent = match state
        .storage
        .get_agent(&principal.workspace_id, &agent_id)
        .await
    {
        Ok(Some(a)) => a,
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "agent_not_found",
                format!("agent `{agent_id}` not found"),
            );
        }
        Err(e) => return map_storage_err(e),
    };
    let now = state.now_ms();
    let session_id = raw
        .get("session_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.next_id("sess"));
    let mut frozen_config = raw.get("config").cloned().unwrap_or_else(|| serde_json::json!({}));
    if !frozen_config.is_object() {
        frozen_config = serde_json::json!({});
    }
    if let Some(obj) = frozen_config.as_object_mut() {
        for field in [
            "environment_id",
            "environment_build_id",
            "vault_ids",
            "title",
            "metadata",
            "resources",
        ] {
            if let Some(val) = raw.get(field)
                && !val.is_null()
            {
                obj.entry(field.to_string()).or_insert_with(|| val.clone());
            }
        }
    }
    // Freeze merged `agent.spec.mcp_servers` + `session.config.mcp_servers` (session overrides same name).
    let merged_mcp_servers = merge_mcp_server_configs(
        agent.spec.get("mcp_servers").and_then(|v| v.as_array()),
        frozen_config.get("mcp_servers").and_then(|v| v.as_array()),
    );
    if !merged_mcp_servers.is_empty()
        && let Some(obj) = frozen_config.as_object_mut()
    {
        obj.insert(
            "mcp_servers".to_string(),
            serde_json::Value::Array(merged_mcp_servers.clone()),
        );
    }
    match state
        .admission
        .check_admission(&crate::ports::AdmissionCheckContext {
            workspace_id: principal.workspace_id.clone(),
            session_id: None,
            action: crate::ports::AdmissionAction::CreateSession,
            projected_cost_picodollars: 0,
        })
        .await
    {
        openma_core::metering::AdmissionDecision::Allow { .. } => {}
        openma_core::metering::AdmissionDecision::Deny {
            code,
            reason,
            retry_after_ms,
        } => {
            let status = if code == "budget_reached" {
                StatusCode::PAYMENT_REQUIRED
            } else if retry_after_ms.is_some() {
                StatusCode::TOO_MANY_REQUESTS
            } else {
                StatusCode::FORBIDDEN
            };
            return json_error(status, &code, reason);
        }
    }
    let session = SessionRecord {
        workspace_id: principal.workspace_id.clone(),
        session_id: session_id.clone(),
        agent_id: agent.agent_id,
        agent_version: req_agent_version.unwrap_or(agent.version),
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

pub(super) async fn list_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<IncludeArchivedQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_sessions(&principal.workspace_id).await {
        Ok(items) => {
            let filtered: Vec<SessionRecord> = items
                .into_iter()
                .filter(|s| query.include_archived || s.status != "archived")
                .collect();
            Json(serde_json::json!({ "data": filtered })).into_response()
        }
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn get_session(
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

pub(super) async fn update_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(req): Json<UpdateSessionRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Some(mut sess) = (match state
        .storage
        .get_session(&principal.workspace_id, &session_id)
        .await
    {
        Ok(s) => s,
        Err(e) => return map_storage_err(e),
    }) else {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    };
    if !sess.config.is_object() {
        sess.config = serde_json::json!({});
    }
    if let Some(obj) = sess.config.as_object_mut() {
        if let Some(patch_cfg) = req.config
            && let Some(patch_obj) = patch_cfg.as_object()
        {
            for (k, v) in patch_obj {
                obj.insert(k.clone(), v.clone());
            }
        }
        if let Some(title) = req.title {
            obj.insert("title".to_string(), serde_json::json!(title));
        }
        if let Some(metadata) = req.metadata {
            obj.insert("metadata".to_string(), metadata);
        }
    }
    match state
        .storage
        .update_session(&principal.workspace_id, &session_id, sess.config, state.now_ms())
        .await
    {
        Ok(Some(updated)) => Json(updated).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "session not found"),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn archive_session(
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
        .archive_session(&principal.workspace_id, &session_id, state.now_ms())
        .await
    {
        Ok(Some(archived)) => Json(archived).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "session not found"),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn delete_session(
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
        .delete_session(&principal.workspace_id, &session_id)
        .await
    {
        Ok(true) => Json(serde_json::json!({
            "id": session_id,
            "type": "session_deleted",
            "deleted": true
        }))
        .into_response(),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "not_found", "session not found"),
        Err(e) => map_storage_err(e),
    }
}

fn extract_session_resources(config: &serde_json::Value) -> Vec<SessionResourceRecord> {
    config
        .get("resources")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| serde_json::from_value::<SessionResourceRecord>(item.clone()).ok())
                .collect()
        })
        .unwrap_or_default()
}

pub(super) async fn list_session_resources(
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
        Ok(Some(sess)) => {
            let resources = extract_session_resources(&sess.config);
            Json(serde_json::json!({ "data": resources, "next_page": null })).into_response()
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "session not found"),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn add_session_resource(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(req): Json<CreateSessionResourceRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Some(mut sess) = (match state
        .storage
        .get_session(&principal.workspace_id, &session_id)
        .await
    {
        Ok(s) => s,
        Err(e) => return map_storage_err(e),
    }) else {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    };
    let rtype = req.resource_type.trim();
    if !matches!(rtype, "file" | "github_repository" | "memory_store") {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            format!("unsupported session resource type `{rtype}` (expected file|github_repository|memory_store)"),
        );
    }
    let clean_url = match (rtype, req.url.as_deref()) {
        ("github_repository", Some(u)) => match sanitize_repo_url(u) {
            Ok(c) => Some(c),
            Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_request", msg),
        },
        ("github_repository", None) => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "github_repository resource requires url",
            );
        }
        _ => req.url,
    };
    let clean_mount = match req.mount_path.as_deref() {
        Some(mp) => match normalize_mount_path(mp) {
            Ok(m) => Some(m),
            Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_request", msg),
        },
        None => None,
    };
    if rtype == "file" && req.file_id.as_deref().is_none_or(|s| s.trim().is_empty()) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request", "file resource requires file_id");
    }
    if rtype == "memory_store"
        && req.memory_store_id.as_deref().is_none_or(|s| s.trim().is_empty())
    {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "memory_store resource requires memory_store_id",
        );
    }
    let now = state.now_ms();
    let rec = SessionResourceRecord {
        id: req.id.unwrap_or_else(|| state.next_id("sres")),
        resource_type: rtype.to_string(),
        file_id: req.file_id,
        url: clean_url,
        checkout: req.checkout,
        mount_path: clean_mount,
        memory_store_id: req.memory_store_id,
        access: req.access,
        instructions: req.instructions,
        created_at_ms: now,
        updated_at_ms: now,
    };
    let mut list = extract_session_resources(&sess.config);
    list.push(rec.clone());
    if !sess.config.is_object() {
        sess.config = serde_json::json!({});
    }
    if let Some(obj) = sess.config.as_object_mut() {
        obj.insert("resources".to_string(), serde_json::to_value(&list).unwrap_or_default());
    }
    match state
        .storage
        .update_session(&principal.workspace_id, &session_id, sess.config, now)
        .await
    {
        Ok(Some(_)) => (StatusCode::CREATED, Json(rec)).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "session not found"),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn get_session_resource(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((session_id, resource_id)): Path<(String, String)>,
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
        Ok(Some(sess)) => {
            if let Some(found) = extract_session_resources(&sess.config)
                .into_iter()
                .find(|r| r.id == resource_id)
            {
                Json(found).into_response()
            } else {
                json_error(StatusCode::NOT_FOUND, "not_found", "session resource not found")
            }
        }
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "session not found"),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn delete_session_resource(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((session_id, resource_id)): Path<(String, String)>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Some(mut sess) = (match state
        .storage
        .get_session(&principal.workspace_id, &session_id)
        .await
    {
        Ok(s) => s,
        Err(e) => return map_storage_err(e),
    }) else {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    };
    let mut list = extract_session_resources(&sess.config);
    let before = list.len();
    list.retain(|r| r.id != resource_id);
    if list.len() == before {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session resource not found");
    }
    if let Some(obj) = sess.config.as_object_mut() {
        obj.insert("resources".to_string(), serde_json::to_value(&list).unwrap_or_default());
    }
    match state
        .storage
        .update_session(&principal.workspace_id, &session_id, sess.config, state.now_ms())
        .await
    {
        Ok(Some(_)) => Json(serde_json::json!({
            "id": resource_id,
            "type": "session_resource_deleted",
            "deleted": true
        }))
        .into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "session not found"),
        Err(e) => map_storage_err(e),
    }
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct TrajectoryQuery {
    format: Option<String>,
}

pub(super) async fn get_session_trajectory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Query(query): Query<TrajectoryQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let fmt = match TrajectoryFormat::parse(query.format.as_deref()) {
        Ok(f) => f,
        Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_request", msg),
    };
    let Some(session) = (match state
        .storage
        .get_session(&principal.workspace_id, &session_id)
        .await
    {
        Ok(s) => s,
        Err(e) => return map_storage_err(e),
    }) else {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    };
    let agent = state
        .storage
        .get_agent(&principal.workspace_id, &session.agent_id)
        .await
        .ok()
        .flatten();
    let threads = state
        .storage
        .list_session_threads(&principal.workspace_id, &session_id)
        .await
        .unwrap_or_default();
    let tiering = state.tiering_service();
    let mut all_events = Vec::new();
    for th in threads {
        let key = ThreadKey::new(&principal.workspace_id, &session_id, &th.thread_id);
        if let Ok(read) = tiering.read_thread_events_tiered(&key, 0, None).await {
            all_events.extend(read.events);
        }
    }
    let usage = state
        .storage
        .list_usage_events(&principal.workspace_id, Some(&session_id))
        .await
        .unwrap_or_default();
    let projected =
        project_session_trajectory(&session, agent.as_ref(), &all_events, &usage, fmt);
    Json(projected).into_response()
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct ListModelsQuery {
    after_id: Option<String>,
    before_id: Option<String>,
    limit: Option<usize>,
}

pub(super) async fn list_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListModelsQuery>,
) -> Response {
    if let Err(r) = require_auth(&state, &headers) {
        return r;
    }
    let page = query_compiled_models(
        query.after_id.as_deref(),
        query.before_id.as_deref(),
        query.limit,
        None,
    );
    Json(page).into_response()
}

pub(super) async fn get_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model_id): Path<String>,
) -> Response {
    if let Err(r) = require_auth(&state, &headers) {
        return r;
    }
    match get_compiled_model(&model_id) {
        Some(card) => Json(card).into_response(),
        None => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("model `{model_id}` was not found"),
        ),
    }
}

