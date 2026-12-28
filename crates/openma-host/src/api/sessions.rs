//! Agent & Session CRUD routes (`/v1/agents`, `/v1/sessions`).

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::protocol::{
    AgentRecord, CreateAgentRequest, CreateSessionRequest, SessionRecord,
};
use openma_storage::ThreadKey;

use super::{AppState, json_error, map_storage_err, require_auth};

pub(super) async fn create_agent(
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

pub(super) async fn list_agents(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_agents(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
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

pub(super) async fn create_session(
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

pub(super) async fn list_sessions(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_sessions(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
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

