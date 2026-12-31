//! Control-Plane General Cross-Sandbox Egress Gateway HTTP endpoints (`INV-S35`, `INV-SEC8`):
//! - `POST /v1/oma/egress/resolve`
//! - `POST /v1/oma/egress/sign`
//! - `POST /v1/oma/egress/forward`
//!
//! Strictly authenticated via zero-cache `Authorization: Basic base64(<session_id>:<oma_sbx_token>)`.

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use openma_core::pomdp::tiering::base64_decode;
use serde::Deserialize;

use crate::egress_gateway::{EgressGatewayError, GatewayForwardInput};

use super::{AppState, json_error};

fn map_gateway_err(err: EgressGatewayError) -> Response {
    let status = StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    json_error(status, &err.code, err.message)
}

async fn authenticate_fence(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<crate::egress_gateway::EgressFenceRecord, Response> {
    let auth_header = headers.get("authorization").and_then(|v| v.to_str().ok());
    state
        .egress_gateway
        .authenticate_basic_fence(auth_header, state.now_ms())
        .await
        .map_err(map_gateway_err)
}

#[derive(Debug, Deserialize)]
pub(super) struct ResolveHostReq {
    pub host: String,
}

pub(super) async fn resolve_egress_host(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ResolveHostReq>,
) -> Response {
    let fence = match authenticate_fence(&state, &headers).await {
        Ok(f) => f,
        Err(resp) => return resp,
    };
    match state.egress_gateway.resolve_host(&fence, &req.host) {
        Ok(decision) => (StatusCode::OK, Json(decision)).into_response(),
        Err(err) => map_gateway_err(err),
    }
}

#[derive(Debug, Deserialize)]
pub(super) struct SignLeafReq {
    pub host: String,
    #[serde(default)]
    pub spki_pem: Option<String>,
    #[serde(default)]
    pub spki_der_base64: Option<String>,
}

pub(super) async fn sign_egress_leaf(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SignLeafReq>,
) -> Response {
    let fence = match authenticate_fence(&state, &headers).await {
        Ok(f) => f,
        Err(resp) => return resp,
    };
    match state
        .egress_gateway
        .sign_leaf_certificate(
            &fence,
            &req.host,
            req.spki_pem.as_deref(),
            req.spki_der_base64.as_deref(),
            state.now_ms(),
        )
        .await
    {
        Ok(signed) => (StatusCode::OK, Json(signed)).into_response(),
        Err(err) => map_gateway_err(err),
    }
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub(super) enum HeaderInput {
    Pairs(Vec<(String, String)>),
    Map(std::collections::BTreeMap<String, String>),
}

impl Default for HeaderInput {
    fn default() -> Self {
        Self::Pairs(Vec::new())
    }
}

impl HeaderInput {
    fn into_pairs(self) -> Vec<(String, String)> {
        match self {
            Self::Pairs(p) => p,
            Self::Map(m) => m.into_iter().collect(),
        }
    }
}

#[derive(Debug, Deserialize)]
pub(super) struct ForwardEgressReq {
    #[serde(default = "default_get_method")]
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HeaderInput,
    #[serde(default)]
    pub body_base64: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
}

fn default_get_method() -> String {
    "GET".to_string()
}

pub(super) async fn forward_egress_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ForwardEgressReq>,
) -> Response {
    let fence = match authenticate_fence(&state, &headers).await {
        Ok(f) => f,
        Err(resp) => return resp,
    };
    let body = if let Some(b64) = req.body_base64 {
        match base64_decode(b64.trim()) {
            Ok(bytes) => bytes,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_body_base64",
                    "body_base64 is not valid base64",
                );
            }
        }
    } else if let Some(text) = req.body {
        text.into_bytes()
    } else {
        Vec::new()
    };

    match state
        .egress_gateway
        .forward_request(
            &fence,
            GatewayForwardInput {
                method: req.method,
                url: req.url,
                headers: req.headers.into_pairs(),
                body,
            },
        )
        .await
    {
        Ok(out) => (StatusCode::OK, Json(out)).into_response(),
        Err(err) => map_gateway_err(err),
    }
}
