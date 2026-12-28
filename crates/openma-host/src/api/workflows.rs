//! Official CMA `workflow_runs` Routes (Open Issue #400, `INV-S20`, `INV-L18`).
//!
//! Backed cleanly outside the 16+2 Pure Kernel tables via `bonds` (`kind = "workflow_run"`,
//! `endpoint = workflow_id`) and governed by Z3-proved `workflow_run_v1` invariants:
//! - Create / List / Get / Cancel / Complete / Ack / Delete
//! - When a session-bound `workflow_run` settles (`completed | failed | cancelled`), automatically
//!   appends an idempotent `user.workflow_run_result` event (`dedupe_key = "wfr_result:{run_id}"`)
//!   into the parent session thread and wakes `EpisodeController` to start a new turn!

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::pomdp::format_iso8601_ms;
use openma_core::protocol::BondRecord;
use openma_core::workflows::{
    WorkflowRunRecord, WorkflowRunStatus, WorkflowRunTransition, apply_workflow_run_transition,
    check_workflow_run_invariants, workflow_run_wake_dedupe_key,
};
use openma_storage::{NewEventInput, ThreadKey};
use serde::Deserialize;

use super::{AppState, json_error, map_storage_err, require_auth};

pub const WORKFLOW_RUN_BOND_KIND: &str = "workflow_run";

fn workflow_run_to_json(rec: &WorkflowRunRecord) -> serde_json::Value {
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
            "cancelled_at".to_string(),
            rec.cancelled_at_ms
                .map(format_iso8601_ms)
                .map(serde_json::Value::String)
                .unwrap_or(serde_json::Value::Null),
        );
    }
    val
}

fn bond_to_workflow_run(b: &BondRecord) -> Option<WorkflowRunRecord> {
    if b.kind != WORKFLOW_RUN_BOND_KIND {
        return None;
    }
    serde_json::from_value::<WorkflowRunRecord>(b.config.clone()).ok()
}

fn workflow_run_to_bond(rec: &WorkflowRunRecord) -> BondRecord {
    BondRecord {
        workspace_id: rec.workspace_id.clone(),
        bond_id: rec.id.clone(),
        kind: WORKFLOW_RUN_BOND_KIND.to_string(),
        endpoint: rec.workflow_id.clone(),
        config: serde_json::to_value(rec).unwrap_or_else(|_| serde_json::json!({})),
        status: rec.status.as_str().to_string(),
        created_at_ms: rec.created_at_ms,
        updated_at_ms: rec.updated_at_ms,
    }
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct CreateWorkflowRunRequest {
    workflow_id: String,
    #[serde(default)]
    run_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    thread_id: Option<String>,
    #[serde(default)]
    input: serde_json::Value,
    #[serde(default)]
    metadata: serde_json::Value,
    #[serde(default)]
    start_immediately: bool,
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct ListWorkflowRunsQuery {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    workflow_id: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    unread_only: bool,
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct CompleteWorkflowRunRequest {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    output: Option<serde_json::Value>,
    #[serde(default)]
    error: Option<String>,
}

async fn create_workflow_run_inner(
    state: &AppState,
    workspace_id: String,
    session_override: Option<String>,
    req: CreateWorkflowRunRequest,
) -> Response {
    let wf_id = req.workflow_id.trim();
    if wf_id.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "workflow_id cannot be empty",
        );
    }
    let session_id = session_override.or_else(|| {
        req.session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    });
    if let Some(ref sid) = session_id
        && state
            .storage
            .get_session(&workspace_id, sid)
            .await
            .ok()
            .flatten()
            .is_none()
    {
        return json_error(StatusCode::NOT_FOUND, "not_found", "session not found");
    }
    let thread_id = session_id.as_ref().map(|_| {
        req.thread_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main")
            .to_string()
    });
    let now = state.now_ms();
    let mut rec = WorkflowRunRecord {
        id: req.run_id.unwrap_or_else(|| state.next_id("wfr")),
        record_type: "workflow_run".to_string(),
        workspace_id,
        workflow_id: wf_id.to_string(),
        session_id,
        thread_id,
        status: WorkflowRunStatus::Queued,
        dispatched: false,
        result_unread: false,
        wakes_emitted: 0,
        wake_event_id: None,
        input: if req.input.is_null() {
            serde_json::json!({})
        } else {
            req.input
        },
        output: None,
        error: None,
        metadata: if req.metadata.is_object() {
            req.metadata
        } else {
            serde_json::json!({})
        },
        created_at_ms: now,
        updated_at_ms: now,
        completed_at_ms: None,
        cancelled_at_ms: None,
    };
    if req.start_immediately {
        if let Err(msg) = apply_workflow_run_transition(&mut rec, WorkflowRunTransition::Start, now)
        {
            return json_error(StatusCode::BAD_REQUEST, "invalid_transition", msg);
        }
    } else if let Err(msg) = check_workflow_run_invariants(&rec) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_workflow_run", msg);
    }

    match state.storage.upsert_bond(workflow_run_to_bond(&rec)).await {
        Ok(_) => (StatusCode::CREATED, Json(workflow_run_to_json(&rec))).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn create_workflow_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateWorkflowRunRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    create_workflow_run_inner(&state, principal.workspace_id, None, req).await
}

pub(super) async fn create_session_workflow_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(req): Json<CreateWorkflowRunRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    create_workflow_run_inner(&state, principal.workspace_id, Some(session_id), req).await
}

async fn list_workflow_runs_inner(
    state: &AppState,
    workspace_id: &str,
    session_override: Option<String>,
    query: ListWorkflowRunsQuery,
) -> Response {
    let session_filter = session_override.or(query.session_id);
    let bonds = match state.storage.list_bonds(workspace_id).await {
        Ok(b) => b,
        Err(e) => return map_storage_err(e),
    };
    let data: Vec<serde_json::Value> = bonds
        .iter()
        .filter_map(bond_to_workflow_run)
        .filter(|r| session_filter.as_deref().is_none_or(|s| r.session_id.as_deref() == Some(s)))
        .filter(|r| query.workflow_id.as_deref().is_none_or(|w| r.workflow_id == w))
        .filter(|r| query.status.as_deref().is_none_or(|st| r.status.as_str() == st))
        .filter(|r| !query.unread_only || r.result_unread)
        .map(|r| workflow_run_to_json(&r))
        .collect();
    Json(serde_json::json!({ "data": data, "next_page": null })).into_response()
}

pub(super) async fn list_workflow_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListWorkflowRunsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    list_workflow_runs_inner(&state, &principal.workspace_id, None, query).await
}

pub(super) async fn list_session_workflow_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Query(query): Query<ListWorkflowRunsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    list_workflow_runs_inner(&state, &principal.workspace_id, Some(session_id), query).await
}

pub(super) async fn get_workflow_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.get_bond(&principal.workspace_id, &run_id).await {
        Ok(Some(b)) => match bond_to_workflow_run(&b) {
            Some(rec) => Json(workflow_run_to_json(&rec)).into_response(),
            None => json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        },
        Ok(None) => json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        Err(e) => map_storage_err(e),
    }
}

/// If the settled `workflow_run` is bound to a session and has an unread result, appends an
/// exact-once `user.workflow_run_result` event (`dedupe_key = "wfr_result:{run_id}"`) to wake a
/// new turn on the parent session (`INV-S20`, `INV-L18`).
async fn maybe_wake_bound_session(state: &AppState, rec: &mut WorkflowRunRecord) {
    if !rec.result_unread || rec.wakes_emitted >= 1 {
        return;
    }
    let Some(ref session_id) = rec.session_id else {
        return;
    };
    let thread_id = rec.thread_id.as_deref().unwrap_or("main");
    let key = ThreadKey::new(&rec.workspace_id, session_id, thread_id);
    let now = state.now_ms();
    let _ = state.storage.ensure_thread(&key, now).await;
    let wake_ev_id = state.next_id("sevt");
    let event = NewEventInput {
        event_id: wake_ev_id.clone(),
        event_type: "user.workflow_run_result".to_string(),
        dedupe_key: Some(workflow_run_wake_dedupe_key(&rec.id)),
        payload: serde_json::json!({
            "workflow_run_id": rec.id,
            "workflow_id": rec.workflow_id,
            "status": rec.status.as_str(),
            "output": rec.output,
            "error": rec.error,
        }),
        is_user_input: true,
        created_at_ms: now,
    };
    for _ in 0..3 {
        let Ok(head) = state.storage.read_head(&key).await else {
            break;
        };
        match state
            .storage
            .append_user_events(&key, head.applied_seq, std::slice::from_ref(&event), now)
            .await
        {
            Ok((_head, appended)) => {
                let recorded_id = appended
                    .first()
                    .map(|e| e.event_id.clone())
                    .unwrap_or(wake_ev_id);
                let _ = apply_workflow_run_transition(
                    rec,
                    WorkflowRunTransition::MarkResultDelivered {
                        wake_event_id: Some(recorded_id),
                    },
                    now,
                );
                state.doorbell.publish(&appended).await;
                state.controller_wake.notify_one();
                break;
            }
            Err(openma_storage::StorageError::CasConflict { .. }) => continue,
            Err(_) => break,
        }
    }
}

pub(super) async fn complete_workflow_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
    Json(req): Json<CompleteWorkflowRunRequest>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match state.storage.get_bond(&principal.workspace_id, &run_id).await {
        Ok(Some(b)) => match bond_to_workflow_run(&b) {
            Some(r) => r,
            None => return json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        },
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        Err(e) => return map_storage_err(e),
    };
    let now = state.now_ms();
    let is_fail = req
        .status
        .as_deref()
        .is_some_and(|s| s.eq_ignore_ascii_case("failed"))
        || req.error.is_some();
    let action = if is_fail {
        WorkflowRunTransition::Fail {
            error: req.error.unwrap_or_else(|| "workflow_failed".to_string()),
        }
    } else {
        WorkflowRunTransition::Complete {
            output: req.output.unwrap_or_else(|| serde_json::json!({})),
        }
    };
    if let Err(msg) = apply_workflow_run_transition(&mut rec, action, now) {
        return json_error(StatusCode::CONFLICT, "invalid_transition", msg);
    }
    maybe_wake_bound_session(&state, &mut rec).await;
    match state.storage.upsert_bond(workflow_run_to_bond(&rec)).await {
        Ok(_) => Json(workflow_run_to_json(&rec)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn cancel_workflow_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match state.storage.get_bond(&principal.workspace_id, &run_id).await {
        Ok(Some(b)) => match bond_to_workflow_run(&b) {
            Some(r) => r,
            None => return json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        },
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        Err(e) => return map_storage_err(e),
    };
    if let Err(msg) =
        apply_workflow_run_transition(&mut rec, WorkflowRunTransition::Cancel, state.now_ms())
    {
        return json_error(StatusCode::CONFLICT, "invalid_transition", msg);
    }
    maybe_wake_bound_session(&state, &mut rec).await;
    match state.storage.upsert_bond(workflow_run_to_bond(&rec)).await {
        Ok(_) => Json(workflow_run_to_json(&rec)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn ack_workflow_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match state.storage.get_bond(&principal.workspace_id, &run_id).await {
        Ok(Some(b)) => match bond_to_workflow_run(&b) {
            Some(r) => r,
            None => return json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        },
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        Err(e) => return map_storage_err(e),
    };
    if rec.session_id.is_some() {
        maybe_wake_bound_session(&state, &mut rec).await;
    } else if let Err(msg) = apply_workflow_run_transition(
        &mut rec,
        WorkflowRunTransition::MarkResultDelivered {
            wake_event_id: None,
        },
        state.now_ms(),
    ) {
        return json_error(StatusCode::CONFLICT, "invalid_transition", msg);
    }
    match state.storage.upsert_bond(workflow_run_to_bond(&rec)).await {
        Ok(_) => Json(workflow_run_to_json(&rec)).into_response(),
        Err(e) => map_storage_err(e),
    }
}

pub(super) async fn delete_workflow_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match state.storage.get_bond(&principal.workspace_id, &run_id).await {
        Ok(Some(b)) if b.kind == WORKFLOW_RUN_BOND_KIND => {}
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        Err(e) => return map_storage_err(e),
    }
    match state
        .storage
        .delete_bond(&principal.workspace_id, &run_id)
        .await
    {
        Ok(true) => Json(serde_json::json!({
            "id": run_id,
            "type": "workflow_run_deleted",
            "deleted": true
        }))
        .into_response(),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "not_found", "workflow_run not found"),
        Err(e) => map_storage_err(e),
    }
}
