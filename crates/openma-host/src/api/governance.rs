//! Open-Source White-Box Governance Routes (`/v1/governance/quota`, `/v1/governance/pricing`).

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::metering::{
    WhiteBoxPricingTable, WorkspaceQuotaPolicy, evaluate_workspace_quota, resolve_model_rate_card,
};

use super::{AppState, map_storage_err, require_auth};
use crate::admission::{
    load_workspace_pricing, load_workspace_quota, save_workspace_pricing, save_workspace_quota,
    summarize_workspace_usage,
};

pub(super) async fn get_workspace_quota(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let policy = load_workspace_quota(state.storage.as_ref(), &principal.workspace_id).await;
    let usage = summarize_workspace_usage(state.storage.as_ref(), &principal.workspace_id).await;
    let decision = evaluate_workspace_quota(
        &policy,
        usage.spent_cost_picodollars,
        usage.total_tokens,
        usage.active_sessions,
        0,
    );
    Json(serde_json::json!({
        "workspace_id": principal.workspace_id,
        "policy": policy,
        "usage": usage,
        "admission": decision,
    }))
    .into_response()
}

pub(super) async fn set_workspace_quota(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(policy): Json<WorkspaceQuotaPolicy>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let saved = match save_workspace_quota(
        state.storage.as_ref(),
        &principal.workspace_id,
        &policy,
        state.now_ms(),
    )
    .await
    {
        Ok(p) => p,
        Err(e) => return map_storage_err(e),
    };
    let usage = summarize_workspace_usage(state.storage.as_ref(), &principal.workspace_id).await;
    let decision = evaluate_workspace_quota(
        &saved,
        usage.spent_cost_picodollars,
        usage.total_tokens,
        usage.active_sessions,
        0,
    );
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "workspace_id": principal.workspace_id,
            "policy": saved,
            "usage": usage,
            "admission": decision,
        })),
    )
        .into_response()
}

pub(super) async fn get_whitebox_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let table = load_workspace_pricing(state.storage.as_ref(), &principal.workspace_id).await;
    Json(serde_json::json!({
        "workspace_id": principal.workspace_id,
        "unit": "picodollars_per_token",
        "picodollars_per_dollar": openma_core::metering::PICODOLLARS_PER_DOLLAR,
        "overrides": table.overrides,
        "defaults": {
            "anthropic:claude-opus-4-6": resolve_model_rate_card("anthropic", "claude-opus-4-6"),
            "anthropic:claude-sonnet-4-6": resolve_model_rate_card("anthropic", "claude-sonnet-4-6"),
            "anthropic:claude-haiku-4-5": resolve_model_rate_card("anthropic", "claude-haiku-4-5"),
            "openai:gpt-4.1": resolve_model_rate_card("openai", "gpt-4.1"),
            "gemini:gemini-2.5-flash": resolve_model_rate_card("gemini", "gemini-2.5-flash"),
        }
    }))
    .into_response()
}

pub(super) async fn set_whitebox_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(table): Json<WhiteBoxPricingTable>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match save_workspace_pricing(
        state.storage.as_ref(),
        &principal.workspace_id,
        &table,
        state.now_ms(),
    )
    .await
    {
        Ok(saved) => Json(serde_json::json!({
            "workspace_id": principal.workspace_id,
            "unit": "picodollars_per_token",
            "overrides": saved.overrides,
        }))
        .into_response(),
        Err(e) => map_storage_err(e),
    }
}
