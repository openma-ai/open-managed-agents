//! Pure Kernel Skills, Content-Addressed Files, Versioned Memory Stores & Usage Metering routes.

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::metering::{MemoryAuditOp, normalize_memory_path, verify_memory_audit_rv};
use openma_core::protocol::{
    CreateFileRequest, CreateMemoryStoreRequest, FileRecord, MemoryStoreRecord,
    UpsertSkillRequest, UsageTotals, WriteMemoryRequest,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::{AppState, json_error, map_storage_err, require_auth};

// --- Pure Kernel Tables #9-#11 (`skills`, `skill_versions`, `files`) ---

const KERNEL_BLOB_KV_NAMESPACE: &str = "kernel_blob";

fn sha256_hex_bytes(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

pub(super) async fn upsert_skill(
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

pub(super) async fn list_skills(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.list_skills(&principal.workspace_id).await {
        Ok(items) => Json(serde_json::json!({ "data": items })).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn list_skill_versions(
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

pub(super) async fn create_file(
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

pub(super) async fn list_files(State(state): State<AppState>, headers: HeaderMap) -> Response {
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
pub(super) struct GetFileQuery {
    #[serde(default)]
    include_content: bool,
}

pub(super) async fn get_file(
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

pub(super) async fn create_memory_store(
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

pub(super) async fn list_memory_stores(State(state): State<AppState>, headers: HeaderMap) -> Response {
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

pub(super) async fn write_memory(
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
pub(super) struct ListMemoriesQuery {
    path: Option<String>,
}

pub(super) async fn list_or_get_memories(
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

pub(super) async fn list_memory_versions(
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

pub(super) async fn redact_memory_version(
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
pub(super) struct UsageQuery {
    session_id: Option<String>,
}

pub(super) async fn get_usage(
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
