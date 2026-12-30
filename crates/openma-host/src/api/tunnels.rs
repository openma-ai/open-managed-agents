//! Official CMA Reverse Tunnels & mTLS CA Certificates Routes (`INV-S30`, `INV-L30`, `INV-SEC6`).
//!
//! Backed cleanly outside the 16+2 Pure Kernel tables via `bonds` (`kind = "tunnel"`,
//! `endpoint = domain`) and driven through the compiled ILVM Tokio adapter
//! (`tunnel_lifecycle_v1_tokio::drive_tokio`) so every lifecycle mutation preserves:
//! - Zero plaintext connector token persistence (`INV_TNL_ZERO_PLAINTEXT_TOKEN`)
//! - Fail-closed rejection of private keys and malformed DER in CA certs (`INV_TNL_NO_PRIVATE_KEY_CA`)
//! - Monotonic `token_generation` fencing & absorbing archive (`INV_TNL_ARCHIVED_ABSORBING`)

use std::sync::Mutex;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::generated::tunnel_lifecycle_v1 as tnl;
use openma_core::pomdp::format_iso8601_ms;
use openma_core::protocol::BondRecord;
use openma_core::tunnels::{
    TUNNEL_BOND_KIND, TunnelCertificateRecord, TunnelRecord, build_tunnel_domain,
    check_tunnel_invariants, derive_tunnel_connector_token, validate_and_parse_ca_pem,
    validate_display_name, verify_tunnel_connector_token,
};
use serde::Deserialize;

use crate::generated::tunnel_lifecycle_v1_tokio::{TunnelLifecycleAsyncPort, drive_tokio};

use super::{AppState, json_error, map_storage_err, require_auth};

const DEFAULT_PAGE_SIZE: usize = 20;
const MAX_PAGE_SIZE: usize = 100;

#[derive(Debug, Clone)]
struct TunnelOpaques;

impl tnl::OpaqueTypes for TunnelOpaques {
    type TunnelDomain = String;
    type ConnectorToken = String;
}

fn resolve_tunnel_root_secret() -> String {
    std::env::var("OPENMA_TUNNEL_SECRET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("OPENMA_VAULT_MASTER_KEY")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_else(|| "openma-v2-local-dev-tunnel-secret".to_string())
}

fn resolve_tunnel_domain_suffix() -> String {
    std::env::var("OPENMA_TUNNEL_DOMAIN_SUFFIX")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "tunnels.openma.local".to_string())
}

fn bond_to_tunnel(b: &BondRecord) -> Option<TunnelRecord> {
    if b.kind != TUNNEL_BOND_KIND {
        return None;
    }
    serde_json::from_value::<TunnelRecord>(b.config.clone()).ok()
}

fn tunnel_to_bond(rec: &TunnelRecord) -> BondRecord {
    BondRecord {
        workspace_id: rec.workspace_id.clone(),
        bond_id: rec.id.clone(),
        kind: TUNNEL_BOND_KIND.to_string(),
        endpoint: rec.domain.clone(),
        config: serde_json::to_value(rec).unwrap_or_else(|_| serde_json::json!({})),
        status: if rec.archived_at_ms.is_some() {
            "archived".to_string()
        } else {
            "active".to_string()
        },
        created_at_ms: rec.created_at_ms,
        updated_at_ms: rec.updated_at_ms,
    }
}

fn tunnel_to_json(rec: &TunnelRecord) -> serde_json::Value {
    serde_json::json!({
        "id": rec.id,
        "type": "tunnel",
        "display_name": rec.display_name,
        "domain": rec.domain,
        "token_generation": rec.token_generation,
        "created_at": format_iso8601_ms(rec.created_at_ms),
        "archived_at": rec.archived_at_ms.map(format_iso8601_ms),
    })
}

fn cert_to_json(cert: &TunnelCertificateRecord) -> serde_json::Value {
    serde_json::json!({
        "id": cert.id,
        "type": "tunnel_certificate",
        "tunnel_id": cert.tunnel_id,
        "fingerprint": cert.fingerprint,
        "expires_at": cert.expires_at,
        "created_at": format_iso8601_ms(cert.created_at_ms),
        "archived_at": cert.archived_at_ms.map(format_iso8601_ms),
    })
}

fn machine_from_record(rec: &TunnelRecord) -> tnl::Machine<TunnelOpaques> {
    let archived = rec.archived_at_ms.is_some();
    // Clamp counters to the finite BFS flow guards while unbounded safety invariants are verified
    // against full `rec` via `check_tunnel_invariants`.
    let state = tnl::TunnelLifecycle {
        phase: if archived {
            tnl::TunnelPhase::Archived
        } else {
            tnl::TunnelPhase::Active
        },
        token_state: if archived {
            tnl::TokenState::Revoked
        } else {
            tnl::TokenState::ActiveToken
        },
        token_generation: rec.token_generation.clamp(1, 2),
        archived_rank: u64::from(archived),
        certs_registered: if rec.certificates.is_empty() { 0 } else { 1 },
        certs_archived: 0,
        domain: Some(rec.domain.clone()),
        plaintext_token_persisted: false,
        private_key_accepted: false,
        ambiguous_op: false,
    };
    tnl::Machine::from_state(state)
}

struct TunnelHostPort<'a> {
    state: &'a AppState,
    root_secret: String,
    pending_record: Mutex<Option<TunnelRecord>>,
    derived_token: Mutex<Option<String>>,
    storage_err: Mutex<Option<String>>,
}

impl TunnelHostPort<'_> {
    fn set_err(&self, msg: String) {
        if let Ok(mut guard) = self.storage_err.lock() {
            *guard = Some(msg);
        }
    }

    fn take_err(&self) -> Option<String> {
        self.storage_err.lock().ok().and_then(|mut g| g.take())
    }

    fn take_record(&self) -> Option<TunnelRecord> {
        self.pending_record.lock().ok().and_then(|mut g| g.take())
    }

    fn take_token(&self) -> Option<String> {
        self.derived_token.lock().ok().and_then(|mut g| g.take())
    }
}

impl TunnelLifecycleAsyncPort<TunnelOpaques> for TunnelHostPort<'_> {
    async fn execute(
        &self,
        effect: tnl::Effect,
        _fsm_state: &tnl::TunnelLifecycle<TunnelOpaques>,
    ) -> tnl::EffectOutcome<TunnelOpaques> {
        match effect {
            tnl::Effect::ProvisionEndpoint => {
                let rec = match self.pending_record.lock().ok().and_then(|g| g.clone()) {
                    Some(r) => r,
                    None => {
                        self.set_err("missing pending tunnel record".to_string());
                        return tnl::EffectOutcome::Rejected;
                    }
                };
                if let Err(e) = check_tunnel_invariants(&rec) {
                    self.set_err(e);
                    return tnl::EffectOutcome::Rejected;
                }
                let bond = tunnel_to_bond(&rec);
                match self.state.storage.upsert_bond(bond).await {
                    Ok(_) => tnl::EffectOutcome::ProvisionEndpointOk(rec.domain),
                    Err(e) => {
                        self.set_err(e.to_string());
                        tnl::EffectOutcome::Rejected
                    }
                }
            }
            tnl::Effect::DeriveConnectorToken { .. } => {
                let rec = match self.pending_record.lock().ok().and_then(|g| g.clone()) {
                    Some(r) => r,
                    None => {
                        self.set_err("missing tunnel record".to_string());
                        return tnl::EffectOutcome::Rejected;
                    }
                };
                match derive_tunnel_connector_token(
                    &self.root_secret,
                    &rec.workspace_id,
                    &rec.id,
                    &rec.connector_token_id,
                ) {
                    Ok(tok) => {
                        if let Ok(mut guard) = self.derived_token.lock() {
                            *guard = Some(tok.clone());
                        }
                        tnl::EffectOutcome::DeriveConnectorTokenOk(tok)
                    }
                    Err(e) => {
                        self.set_err(e);
                        tnl::EffectOutcome::Rejected
                    }
                }
            }
            tnl::Effect::PersistTokenRotation { .. } => {
                let rec = match self.pending_record.lock().ok().and_then(|g| g.clone()) {
                    Some(r) => r,
                    None => {
                        self.set_err("missing updated tunnel record".to_string());
                        return tnl::EffectOutcome::Rejected;
                    }
                };
                if let Err(e) = check_tunnel_invariants(&rec) {
                    self.set_err(e);
                    return tnl::EffectOutcome::Rejected;
                }
                match self.state.storage.upsert_bond(tunnel_to_bond(&rec)).await {
                    Ok(_) => tnl::EffectOutcome::PersistTokenRotationOk(true),
                    Err(e) => {
                        self.set_err(e.to_string());
                        tnl::EffectOutcome::Rejected
                    }
                }
            }
            tnl::Effect::RegisterCaCert { .. } => {
                let rec = match self.pending_record.lock().ok().and_then(|g| g.clone()) {
                    Some(r) => r,
                    None => {
                        self.set_err("missing updated tunnel record".to_string());
                        return tnl::EffectOutcome::Rejected;
                    }
                };
                if let Err(e) = check_tunnel_invariants(&rec) {
                    self.set_err(e);
                    return tnl::EffectOutcome::Rejected;
                }
                match self.state.storage.upsert_bond(tunnel_to_bond(&rec)).await {
                    Ok(_) => tnl::EffectOutcome::RegisterCaCertOk(true),
                    Err(e) => {
                        self.set_err(e.to_string());
                        tnl::EffectOutcome::Rejected
                    }
                }
            }
            tnl::Effect::ArchiveCaCert => {
                let rec = match self.pending_record.lock().ok().and_then(|g| g.clone()) {
                    Some(r) => r,
                    None => {
                        self.set_err("missing updated tunnel record".to_string());
                        return tnl::EffectOutcome::Rejected;
                    }
                };
                if let Err(e) = check_tunnel_invariants(&rec) {
                    self.set_err(e);
                    return tnl::EffectOutcome::Rejected;
                }
                match self.state.storage.upsert_bond(tunnel_to_bond(&rec)).await {
                    Ok(_) => tnl::EffectOutcome::ArchiveCaCertOk(true),
                    Err(e) => {
                        self.set_err(e.to_string());
                        tnl::EffectOutcome::Rejected
                    }
                }
            }
            tnl::Effect::ArchiveTunnelRecord => {
                let rec = match self.pending_record.lock().ok().and_then(|g| g.clone()) {
                    Some(r) => r,
                    None => {
                        self.set_err("missing updated tunnel record".to_string());
                        return tnl::EffectOutcome::Rejected;
                    }
                };
                if let Err(e) = check_tunnel_invariants(&rec) {
                    self.set_err(e);
                    return tnl::EffectOutcome::Rejected;
                }
                match self.state.storage.upsert_bond(tunnel_to_bond(&rec)).await {
                    Ok(_) => tnl::EffectOutcome::ArchiveTunnelRecordOk(true),
                    Err(e) => {
                        self.set_err(e.to_string());
                        tnl::EffectOutcome::Rejected
                    }
                }
            }
            tnl::Effect::ReconcileTunnelState => {
                let archived = self
                    .pending_record
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|r| r.archived_at_ms.is_some()))
                    .unwrap_or(true);
                tnl::EffectOutcome::ReconcileTunnelStateOk(archived)
            }
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct CreateTunnelHttpReq {
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    tunnel_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct ListTunnelsQuery {
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    page: Option<String>,
    #[serde(default)]
    include_archived: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct RotateTunnelTokenHttpReq {
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(super) struct VerifyTunnelTokenHttpReq {
    tunnel_token: String,
}

#[derive(Debug, Deserialize)]
pub(super) struct CreateTunnelCertHttpReq {
    ca_certificate_pem: String,
}

fn parse_page_offset(page: Option<&str>) -> Result<usize, Response> {
    match page {
        None => Ok(0),
        Some(raw) => raw.parse::<usize>().map_err(|_| {
            json_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid page cursor",
            )
        }),
    }
}

pub(super) async fn create_tunnel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateTunnelHttpReq>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let display_name = match validate_display_name(req.display_name.as_deref()) {
        Ok(v) => v,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, "invalid_request", e),
    };
    let tunnel_id = req
        .tunnel_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| state.next_id("tnl"));
    let domain_suffix = resolve_tunnel_domain_suffix();
    let domain = match build_tunnel_domain(&tunnel_id, &domain_suffix) {
        Ok(d) => d,
        Err(e) => return json_error(StatusCode::BAD_REQUEST, "invalid_request", e),
    };
    let now = state.now_ms();
    let rec = TunnelRecord {
        id: tunnel_id,
        workspace_id: principal.workspace_id,
        display_name,
        domain,
        connector_token_id: state.next_id("ttok"),
        token_generation: 1,
        certificates: Vec::new(),
        created_at_ms: now,
        updated_at_ms: now,
        archived_at_ms: None,
    };

    let mut machine = tnl::Machine::<TunnelOpaques>::with_opaques();
    let port = TunnelHostPort {
        state: &state,
        root_secret: resolve_tunnel_root_secret(),
        pending_record: Mutex::new(Some(rec)),
        derived_token: Mutex::new(None),
        storage_err: Mutex::new(None),
    };
    match drive_tokio(
        &mut machine,
        tnl::Input::StartProvision,
        &port,
        8,
        tnl::OnViolation::FailFast,
    )
    .await
    {
        Ok(out) if matches!(out.finished, Some(Ok(()))) => {
            let saved = port.take_record().expect("pending tunnel present");
            (StatusCode::CREATED, Json(tunnel_to_json(&saved))).into_response()
        }
        Ok(_) | Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "tunnel_provision_failed",
            port.take_err()
                .unwrap_or_else(|| "failed to provision tunnel".to_string()),
        ),
    }
}

pub(super) async fn list_tunnels(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListTunnelsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let offset = match parse_page_offset(query.page.as_deref()) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let limit = query
        .limit
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE);
    let include_archived = query.include_archived.unwrap_or(false);

    let bonds = match state.storage.list_bonds(&principal.workspace_id).await {
        Ok(v) => v,
        Err(e) => return map_storage_err(e),
    };
    let mut tunnels: Vec<TunnelRecord> = bonds
        .iter()
        .filter_map(bond_to_tunnel)
        .filter(|t| include_archived || t.archived_at_ms.is_none())
        .collect();
    // Reverse chronological order `(created_at_ms DESC, id DESC)` matching CMA list semantics.
    tunnels.sort_by(|a, b| {
        b.created_at_ms
            .cmp(&a.created_at_ms)
            .then_with(|| b.id.cmp(&a.id))
    });
    let total = tunnels.len();
    let page_items: Vec<serde_json::Value> = tunnels
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|t| tunnel_to_json(&t))
        .collect();
    let next_page = if offset + page_items.len() < total {
        Some((offset + page_items.len()).to_string())
    } else {
        None
    };
    Json(serde_json::json!({
        "data": page_items,
        "next_page": next_page,
    }))
    .into_response()
}

async fn load_tunnel(
    state: &AppState,
    workspace_id: &str,
    tunnel_id: &str,
) -> Result<TunnelRecord, Response> {
    match state.storage.get_bond(workspace_id, tunnel_id).await {
        Ok(Some(b)) => bond_to_tunnel(&b).ok_or_else(|| {
            json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("Tunnel {tunnel_id} was not found"),
            )
        }),
        Ok(None) => Err(json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Tunnel {tunnel_id} was not found"),
        )),
        Err(e) => Err(map_storage_err(e)),
    }
}

pub(super) async fn get_tunnel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(tunnel_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match load_tunnel(&state, &principal.workspace_id, &tunnel_id).await {
        Ok(rec) => Json(tunnel_to_json(&rec)).into_response(),
        Err(r) => r,
    }
}

pub(super) async fn archive_tunnel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(tunnel_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match load_tunnel(&state, &principal.workspace_id, &tunnel_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    if rec.archived_at_ms.is_some() {
        return Json(tunnel_to_json(&rec)).into_response();
    }
    let mut machine = machine_from_record(&rec);
    let now = state.now_ms();
    rec.archived_at_ms = Some(now);
    rec.updated_at_ms = now;

    let port = TunnelHostPort {
        state: &state,
        root_secret: resolve_tunnel_root_secret(),
        pending_record: Mutex::new(Some(rec)),
        derived_token: Mutex::new(None),
        storage_err: Mutex::new(None),
    };
    match drive_tokio(
        &mut machine,
        tnl::Input::StartArchiveTunnel,
        &port,
        8,
        tnl::OnViolation::FailFast,
    )
    .await
    {
        Ok(out) if matches!(out.finished, Some(Ok(()))) => {
            let saved = port.take_record().expect("archived tunnel present");
            Json(tunnel_to_json(&saved)).into_response()
        }
        Ok(_) | Err(_) => json_error(
            StatusCode::CONFLICT,
            "tunnel_archive_failed",
            port.take_err()
                .unwrap_or_else(|| "failed to archive tunnel".to_string()),
        ),
    }
}

pub(super) async fn reveal_tunnel_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(tunnel_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let rec = match load_tunnel(&state, &principal.workspace_id, &tunnel_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    if rec.archived_at_ms.is_some() {
        return json_error(
            StatusCode::CONFLICT,
            "tunnel_archived",
            format!("Tunnel {tunnel_id} is archived and cannot reveal a connector token"),
        );
    }
    let mut machine = machine_from_record(&rec);
    let token_id = rec.connector_token_id.clone();
    let token_gen = rec.token_generation;
    let port = TunnelHostPort {
        state: &state,
        root_secret: resolve_tunnel_root_secret(),
        pending_record: Mutex::new(Some(rec)),
        derived_token: Mutex::new(None),
        storage_err: Mutex::new(None),
    };
    match drive_tokio(
        &mut machine,
        tnl::Input::StartRevealToken,
        &port,
        8,
        tnl::OnViolation::FailFast,
    )
    .await
    {
        Ok(out) if matches!(out.finished, Some(Ok(()))) => {
            let tok = port.take_token().expect("derived token present");
            Json(serde_json::json!({
                "id": token_id,
                "type": "tunnel_token",
                "tunnel_token": tok,
                "token_generation": token_gen,
            }))
            .into_response()
        }
        Ok(_) | Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "token_reveal_failed",
            port.take_err()
                .unwrap_or_else(|| "failed to derive connector token".to_string()),
        ),
    }
}

pub(super) async fn rotate_tunnel_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(tunnel_id): Path<String>,
    body: Option<Json<RotateTunnelTokenHttpReq>>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let _reason = body.and_then(|b| b.0.reason);
    let mut rec = match load_tunnel(&state, &principal.workspace_id, &tunnel_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    if rec.archived_at_ms.is_some() {
        return json_error(
            StatusCode::CONFLICT,
            "tunnel_archived",
            format!("Tunnel {tunnel_id} is archived and cannot rotate its connector token"),
        );
    }
    let mut machine = machine_from_record(&rec);
    let next_token_id = state.next_id("ttok");
    let root_secret = resolve_tunnel_root_secret();
    let derived = match derive_tunnel_connector_token(
        &root_secret,
        &rec.workspace_id,
        &rec.id,
        &next_token_id,
    ) {
        Ok(t) => t,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "token_derive_failed", e),
    };
    rec.connector_token_id = next_token_id.clone();
    rec.token_generation = rec.token_generation.saturating_add(1);
    rec.updated_at_ms = state.now_ms();
    let next_gen = rec.token_generation;

    let port = TunnelHostPort {
        state: &state,
        root_secret,
        pending_record: Mutex::new(Some(rec)),
        derived_token: Mutex::new(None),
        storage_err: Mutex::new(None),
    };
    match drive_tokio(
        &mut machine,
        tnl::Input::StartRotateToken,
        &port,
        8,
        tnl::OnViolation::FailFast,
    )
    .await
    {
        Ok(out) if matches!(out.finished, Some(Ok(()))) => Json(serde_json::json!({
            "id": next_token_id,
            "type": "tunnel_token",
            "tunnel_token": derived,
            "token_generation": next_gen,
        }))
        .into_response(),
        Ok(_) | Err(_) => json_error(
            StatusCode::CONFLICT,
            "token_rotate_failed",
            port.take_err()
                .unwrap_or_else(|| "failed to rotate connector token".to_string()),
        ),
    }
}

pub(super) async fn verify_tunnel_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(tunnel_id): Path<String>,
    Json(req): Json<VerifyTunnelTokenHttpReq>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let rec = match load_tunnel(&state, &principal.workspace_id, &tunnel_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let root_secret = resolve_tunnel_root_secret();
    let valid = verify_tunnel_connector_token(&root_secret, &rec, &req.tunnel_token);
    Json(serde_json::json!({
        "valid": valid,
        "tunnel_id": rec.id,
        "domain": rec.domain,
        "archived": rec.archived_at_ms.is_some(),
        "token_generation": rec.token_generation,
    }))
    .into_response()
}

pub(super) async fn create_tunnel_certificate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(tunnel_id): Path<String>,
    Json(req): Json<CreateTunnelCertHttpReq>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match load_tunnel(&state, &principal.workspace_id, &tunnel_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    if rec.archived_at_ms.is_some() {
        return json_error(
            StatusCode::CONFLICT,
            "tunnel_archived",
            format!("Tunnel {tunnel_id} is archived and cannot accept new CA certificates"),
        );
    }
    let mut machine = machine_from_record(&rec);
    match validate_and_parse_ca_pem(&req.ca_certificate_pem) {
        Err((cert_kind, err_msg)) => {
            // Exercise ILVM fail-closed guard explicitly even on invalid input.
            let port = TunnelHostPort {
                state: &state,
                root_secret: resolve_tunnel_root_secret(),
                pending_record: Mutex::new(None),
                derived_token: Mutex::new(None),
                storage_err: Mutex::new(None),
            };
            let _ = drive_tokio(
                &mut machine,
                tnl::Input::StartRegisterCertificate { cert_kind },
                &port,
                4,
                tnl::OnViolation::FailFast,
            )
            .await;
            json_error(StatusCode::BAD_REQUEST, "invalid_request", err_msg)
        }
        Ok(validated) => {
            let now = state.now_ms();
            let cert = TunnelCertificateRecord {
                id: state.next_id("tcert"),
                tunnel_id: rec.id.clone(),
                fingerprint: validated.fingerprint,
                expires_at: validated.expires_at,
                created_at_ms: now,
                archived_at_ms: None,
            };
            rec.certificates.push(cert.clone());
            rec.updated_at_ms = now;

            let port = TunnelHostPort {
                state: &state,
                root_secret: resolve_tunnel_root_secret(),
                pending_record: Mutex::new(Some(rec)),
                derived_token: Mutex::new(None),
                storage_err: Mutex::new(None),
            };
            match drive_tokio(
                &mut machine,
                tnl::Input::StartRegisterCertificate {
                    cert_kind: tnl::CertInput::ValidPublicCert,
                },
                &port,
                8,
                tnl::OnViolation::FailFast,
            )
            .await
            {
                Ok(out) if matches!(out.finished, Some(Ok(()))) => {
                    (StatusCode::CREATED, Json(cert_to_json(&cert))).into_response()
                }
                Ok(_) | Err(_) => json_error(
                    StatusCode::CONFLICT,
                    "cert_register_failed",
                    port.take_err()
                        .unwrap_or_else(|| "failed to register CA certificate".to_string()),
                ),
            }
        }
    }
}

pub(super) async fn list_tunnel_certificates(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(tunnel_id): Path<String>,
    Query(query): Query<ListTunnelsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let offset = match parse_page_offset(query.page.as_deref()) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let limit = query
        .limit
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE);
    let include_archived = query.include_archived.unwrap_or(false);

    let rec = match load_tunnel(&state, &principal.workspace_id, &tunnel_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let mut certs: Vec<TunnelCertificateRecord> = rec
        .certificates
        .into_iter()
        .filter(|c| include_archived || c.archived_at_ms.is_none())
        .collect();
    certs.sort_by(|a, b| {
        b.created_at_ms
            .cmp(&a.created_at_ms)
            .then_with(|| b.id.cmp(&a.id))
    });
    let total = certs.len();
    let page_items: Vec<serde_json::Value> = certs
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|c| cert_to_json(&c))
        .collect();
    let next_page = if offset + page_items.len() < total {
        Some((offset + page_items.len()).to_string())
    } else {
        None
    };
    Json(serde_json::json!({
        "data": page_items,
        "next_page": next_page,
    }))
    .into_response()
}

pub(super) async fn get_tunnel_certificate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((tunnel_id, certificate_id)): Path<(String, String)>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let rec = match load_tunnel(&state, &principal.workspace_id, &tunnel_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    match rec.certificates.iter().find(|c| c.id == certificate_id) {
        Some(cert) => Json(cert_to_json(cert)).into_response(),
        None => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Tunnel certificate {certificate_id} was not found"),
        ),
    }
}

pub(super) async fn archive_tunnel_certificate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((tunnel_id, certificate_id)): Path<(String, String)>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match load_tunnel(&state, &principal.workspace_id, &tunnel_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let Some(idx) = rec.certificates.iter().position(|c| c.id == certificate_id) else {
        return json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Tunnel certificate {certificate_id} was not found"),
        );
    };
    if rec.certificates[idx].archived_at_ms.is_some() {
        return Json(cert_to_json(&rec.certificates[idx])).into_response();
    }
    if rec.archived_at_ms.is_some() {
        return json_error(
            StatusCode::CONFLICT,
            "tunnel_archived",
            format!("Tunnel {tunnel_id} is archived"),
        );
    }
    // Prepare FSM with at least one unarchived cert (`certs_registered = 1, certs_archived = 0`).
    let mut machine = machine_from_record(&rec);
    let now = state.now_ms();
    rec.certificates[idx].archived_at_ms = Some(now);
    rec.updated_at_ms = now;
    let archived_cert = rec.certificates[idx].clone();

    let port = TunnelHostPort {
        state: &state,
        root_secret: resolve_tunnel_root_secret(),
        pending_record: Mutex::new(Some(rec)),
        derived_token: Mutex::new(None),
        storage_err: Mutex::new(None),
    };
    match drive_tokio(
        &mut machine,
        tnl::Input::StartArchiveCertificate,
        &port,
        8,
        tnl::OnViolation::FailFast,
    )
    .await
    {
        Ok(out) if matches!(out.finished, Some(Ok(()))) => {
            Json(cert_to_json(&archived_cert)).into_response()
        }
        Ok(_) | Err(_) => json_error(
            StatusCode::CONFLICT,
            "cert_archive_failed",
            port.take_err()
                .unwrap_or_else(|| "failed to archive tunnel certificate".to_string()),
        ),
    }
}
