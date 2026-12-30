//! EventLog ingress, pagination, explicit compaction, ILVM cold offload,
//! dormant freeze sweep, multi-thread CRUD, and outcome projection routes.

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::pomdp::DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES;
use openma_core::protocol::{
    AppendEventsRequest, AppendEventsResponse, SessionEventRecord, SessionWatermarkVector,
};
use openma_storage::{NewEventInput, StorageError, ThreadKey};
use serde::Deserialize;

use super::{AppState, json_error, map_storage_err, require_auth};
use crate::cold_offload_driver::{offload_thread_via_ilvm, sweep_dormant_threads_via_ilvm};
use crate::idempotency::{HttpIdempotencyStore, IdemSideEffectOutcome};

fn default_thread_id() -> String {
    "main".to_string()
}

pub(super) async fn append_events(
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
    let idem_store = state.idempotency.clone();
    let ws = principal.workspace_id.clone();

    let run_append = || async move {
        let err_body = |code: &str, msg: String| {
            serde_json::json!({ "error": { "code": code, "message": msg } })
        };

        if state
            .storage
            .get_session(&principal.workspace_id, &session_id)
            .await
            .ok()
            .flatten()
            .is_none()
        {
            return IdemSideEffectOutcome::RejectPreEffect(
                StatusCode::NOT_FOUND,
                err_body("not_found", "session not found".to_string()),
            );
        }

        // Check pluggable Governance / Billing Admission Hook on billable user inputs
        // (never block `user.interrupt` so operators can always stop running turns!).
        let has_billable_input = req
            .events
            .iter()
            .any(|ev| ev.event_type.starts_with("user.") && ev.event_type != "user.interrupt");
        if has_billable_input {
            if let openma_core::metering::AdmissionDecision::Deny {
                code,
                reason,
                retry_after_ms,
            } = state
                .admission
                .check_admission(&crate::ports::AdmissionCheckContext {
                    workspace_id: principal.workspace_id.clone(),
                    session_id: Some(session_id.clone()),
                    action: crate::ports::AdmissionAction::SubmitUserInput,
                    projected_cost_picodollars: 0,
                })
                .await
            {
                let status = if code == "budget_reached" {
                    StatusCode::PAYMENT_REQUIRED
                } else if retry_after_ms.is_some() {
                    StatusCode::TOO_MANY_REQUESTS
                } else {
                    StatusCode::FORBIDDEN
                };
                return IdemSideEffectOutcome::RejectPreEffect(status, err_body(&code, reason));
            }
        }

        let key = ThreadKey::new(&principal.workspace_id, &session_id, &req.thread_id);
        let now = state.now_ms();
        if let Ok(existing_head) = state.storage.read_head(&key).await
            && existing_head.phase == "archived"
        {
            return IdemSideEffectOutcome::RejectPreEffect(
                StatusCode::CONFLICT,
                err_body(
                    "thread_archived",
                    format!("cannot append events to archived thread `{}`", req.thread_id),
                ),
            );
        }
        if let Err(e) = state.storage.ensure_thread(&key, now).await {
            return IdemSideEffectOutcome::Ambiguous(
                StatusCode::INTERNAL_SERVER_ERROR,
                err_body("storage_error", e.to_string()),
            );
        }

        let raw_inputs: Vec<NewEventInput> = req
            .events
            .into_iter()
            .map(|ev| {
                let is_user_input = ev.event_type.starts_with("user.");
                let payload = ev.effective_payload();
                NewEventInput {
                    event_id: ev.event_id.unwrap_or_else(|| state.next_id("sevt")),
                    event_type: ev.event_type,
                    dedupe_key: ev.dedupe_key,
                    payload,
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
                Err(e) => {
                    return IdemSideEffectOutcome::RejectPreEffect(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        err_body("storage_error", e.to_string()),
                    );
                }
            }
        } else {
            raw_inputs.clone()
        };

        // CAS retry loop (up to 4 attempts on concurrent thread_seq race)
        for _ in 0..4 {
            let head = match state.storage.read_head(&key).await {
                Ok(h) => h,
                Err(e) => {
                    return IdemSideEffectOutcome::Ambiguous(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        err_body("storage_error", e.to_string()),
                    );
                }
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
                    return IdemSideEffectOutcome::Commit(StatusCode::CREATED, resp_json);
                }
                Err(StorageError::CasConflict { .. }) => continue,
                Err(StorageError::NotFound(msg)) => {
                    return IdemSideEffectOutcome::RejectPreEffect(
                        StatusCode::NOT_FOUND,
                        err_body("not_found", msg),
                    );
                }
                Err(e) => {
                    return IdemSideEffectOutcome::Ambiguous(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        err_body("storage_error", e.to_string()),
                    );
                }
            }
        }

        IdemSideEffectOutcome::RejectPreEffect(
            StatusCode::CONFLICT,
            err_body(
                "cas_conflict",
                "concurrent writes exhausted CAS retries".to_string(),
            ),
        )
    };

    if let Some(ref ik) = idem_key {
        return idem_store
            .execute_idempotent(&ws, "POST", &path, ik, &req_hash, run_append)
            .await;
    }

    match run_append().await {
        IdemSideEffectOutcome::Commit(status, body)
        | IdemSideEffectOutcome::RejectPreEffect(status, body)
        | IdemSideEffectOutcome::Ambiguous(status, body) => (status, Json(body)).into_response(),
    }
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct CompactSessionRequest {
    #[serde(default = "default_thread_id")]
    thread_id: String,
    #[serde(default)]
    reason: Option<String>,
}

pub(super) async fn compact_session(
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
pub(super) struct ListEventsQuery {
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

pub(super) fn parse_opaque_page(page: Option<&str>) -> Result<SessionWatermarkVector, Response> {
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

pub(super) async fn list_events(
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

pub(super) async fn list_thread_events_route(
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
pub(super) struct OffloadThreadRequest {
    /// `"active"` (default: `archived_seq <= base_seq`) or `"freeze"` (dormant full freeze -> 0 hot rows).
    #[serde(default)]
    mode: Option<String>,
}

pub(super) async fn offload_thread_route(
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
pub(super) struct TieringSweepRequest {
    #[serde(default)]
    idle_after_ms: Option<i64>,
    #[serde(default)]
    limit: Option<usize>,
}

pub(super) async fn sweep_dormant_threads_route(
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
pub(super) struct ListThreadsQuery {
    #[serde(default)]
    include_archived: bool,
}

pub(super) async fn list_session_threads_route(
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

pub(super) async fn get_session_outcomes_route(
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

pub(super) async fn archive_thread_route(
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

pub(super) async fn get_thread_head(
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

