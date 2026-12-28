//! Outer Bond registration & thin HTTP ingress routes (`/v1/bonds/*`).

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::protocol::{BondRecord, CreateBondRequest};
use openma_storage::ThreadKey;
use serde::Deserialize;

use super::{AppState, json_error, map_storage_err, require_auth};

pub(super) async fn upsert_bond(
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

pub(super) async fn list_bonds(State(state): State<AppState>, headers: HeaderMap) -> Response {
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
pub(super) struct CodeModeRunRequest {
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

pub(super) async fn run_code_mode_step(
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

pub(super) async fn ingest_matter_inbound(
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
pub(super) struct InvokeServerToolHttpReq {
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

pub(super) async fn invoke_server_tool(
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

