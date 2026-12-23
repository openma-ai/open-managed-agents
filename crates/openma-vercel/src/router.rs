//! Stateless Axum Router for Vercel Rust Serverless Functions.
//!
//! Zero background polling loops, zero coupling to `openma-host` or `openma-worker-cf`.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use openma_core::protocol::SessionRecord;
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadKey};
use serde::{Deserialize, Serialize};

use crate::handler::VercelStatelessStepHandler;

pub struct VercelAppState<S: StoragePort> {
    pub store: Arc<S>,
    pub step_handler: Arc<VercelStatelessStepHandler<S>>,
    pub workspace_id: String,
}

impl<S: StoragePort> Clone for VercelAppState<S> {
    fn clone(&self) -> Self {
        Self {
            store: self.store.clone(),
            step_handler: self.step_handler.clone(),
            workspace_id: self.workspace_id.clone(),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct CreateSessionReq {
    pub session_id: String,
    pub agent_id: String,
    pub title: String,
}

#[derive(Debug, Deserialize)]
pub struct AppendEventReq {
    pub thread_id: Option<String>,
    pub event_id: String,
    pub event_type: String,
    pub dedupe_key: Option<String>,
    pub payload: serde_json::Value,
    #[serde(default = "default_is_user_input")]
    pub is_user_input: bool,
}

fn default_is_user_input() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub struct ListEventsQuery {
    pub thread_id: Option<String>,
    pub after_seq: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub struct CronTickReq {
    pub max_threads: Option<usize>,
    pub now_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    error: String,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn map_storage_error(err: StorageError) -> (StatusCode, Json<ErrorBody>) {
    let status = match &err {
        StorageError::NotFound(_) => StatusCode::NOT_FOUND,
        StorageError::Duplicate(_) | StorageError::CasConflict { .. } => StatusCode::CONFLICT,
        StorageError::LeaseFenceRejected { .. } => StatusCode::PRECONDITION_FAILED,
        StorageError::Backend(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (
        status,
        Json(ErrorBody {
            error: err.to_string(),
        }),
    )
}

pub fn build_vercel_router<S: StoragePort + 'static>(state: VercelAppState<S>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/sessions", post(create_session::<S>).get(list_sessions::<S>))
        .route(
            "/v1/sessions/{session_id}/events",
            post(append_event::<S>).get(list_events::<S>),
        )
        .route("/internal/vercel/cron-tick", post(cron_tick::<S>))
        .with_state(state)
}

async fn healthz() -> impl IntoResponse {
    Json(serde_json::json!({ "status": "ok", "runtime": "openma-vercel" }))
}

async fn create_session<S: StoragePort>(
    State(state): State<VercelAppState<S>>,
    Json(req): Json<CreateSessionReq>,
) -> impl IntoResponse {
    let ts = now_ms();
    let rec = SessionRecord {
        workspace_id: state.workspace_id.clone(),
        session_id: req.session_id.clone(),
        agent_id: req.agent_id,
        agent_version: 1,
        config: serde_json::json!({ "title": req.title }),
        status: "active".to_string(),
        created_at_ms: ts,
        updated_at_ms: ts,
    };
    match state.store.create_session(rec).await {
        Ok(created) => {
            let key = ThreadKey::new(&state.workspace_id, &created.session_id, "main");
            if let Err(e) = state.store.ensure_thread(&key, ts).await {
                return map_storage_error(e).into_response();
            }
            (StatusCode::CREATED, Json(created)).into_response()
        }
        Err(e) => map_storage_error(e).into_response(),
    }
}

async fn list_sessions<S: StoragePort>(
    State(state): State<VercelAppState<S>>,
) -> impl IntoResponse {
    match state.store.list_sessions(&state.workspace_id).await {
        Ok(list) => Json(serde_json::json!({ "data": list })).into_response(),
        Err(e) => map_storage_error(e).into_response(),
    }
}

async fn append_event<S: StoragePort>(
    State(state): State<VercelAppState<S>>,
    Path(session_id): Path<String>,
    Json(req): Json<AppendEventReq>,
) -> impl IntoResponse {
    let ts = now_ms();
    let thread_id = req.thread_id.unwrap_or_else(|| "main".to_string());
    let key = ThreadKey::new(&state.workspace_id, &session_id, &thread_id);
    let head = match state.store.ensure_thread(&key, ts).await {
        Ok(h) => h,
        Err(e) => return map_storage_error(e).into_response(),
    };
    let input = NewEventInput {
        event_id: req.event_id,
        event_type: req.event_type,
        dedupe_key: req.dedupe_key,
        payload: req.payload,
        is_user_input: req.is_user_input,
        created_at_ms: ts,
    };
    match state
        .store
        .append_user_events(&key, head.applied_seq, &[input], ts)
        .await
    {
        Ok((next_head, appended)) => (
            StatusCode::CREATED,
            Json(serde_json::json!({
                "head": next_head,
                "events": appended,
            })),
        )
            .into_response(),
        Err(e) => map_storage_error(e).into_response(),
    }
}

async fn list_events<S: StoragePort>(
    State(state): State<VercelAppState<S>>,
    Path(session_id): Path<String>,
    Query(q): Query<ListEventsQuery>,
) -> impl IntoResponse {
    let thread_id = q.thread_id.unwrap_or_else(|| "main".to_string());
    let key = ThreadKey::new(&state.workspace_id, &session_id, &thread_id);
    match state
        .store
        .list_thread_events(&key, q.after_seq.unwrap_or(0))
        .await
    {
        Ok(events) => Json(serde_json::json!({ "data": events })).into_response(),
        Err(e) => map_storage_error(e).into_response(),
    }
}

async fn cron_tick<S: StoragePort>(
    State(state): State<VercelAppState<S>>,
    Json(req): Json<CronTickReq>,
) -> impl IntoResponse {
    let ts = req.now_ms.unwrap_or_else(now_ms);
    let max_threads = req.max_threads.unwrap_or(8).clamp(1, 64);
    match state.step_handler.run_cron_tick(ts, max_threads).await {
        Ok(report) => Json(report).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: e.to_string(),
            }),
        )
            .into_response(),
    }
}
