//! Pure Kernel Vaults & AES-256-GCM Encrypted Credentials API (`INV-SEC3`, `INV-L9`).

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::protocol::{
    CreateVaultRequest, CredentialSummary, UpsertCredentialRequest, VaultRecord,
};
use openma_core::vault::{VaultLifecycleOp, verify_vault_lifecycle_rv};

use super::{AppState, json_error, map_storage_err, require_auth};
use crate::vault::VaultServiceError;

// --- Pure Kernel Vaults & Encrypted Credentials API (`INV-SEC3`, `INV-L9`) ---

pub(super) async fn create_vault(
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

pub(super) async fn list_vaults(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_vaults(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn upsert_credential(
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

pub(super) async fn list_credentials(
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

pub(super) async fn delete_credential(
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

