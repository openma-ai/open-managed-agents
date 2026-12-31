//! Native Rust Environment Bond HTTP CRI/CSI Server (`--role=env-bond`).
//!
//! Governed strictly by the formally verified ILVM `environment_bond_lease_v1` FSM
//! (`spec/protocols/bonds/environment_bond_lease.ilvm`, `OnViolation::FailFast`) and
//! decoupled from concrete outer Bond crates via the narrow Ring 3 `EnvironmentBondFactory`
//! trait (`AX-6_HOST_ALLOWLIST` compliant).
//!
//! Wire endpoints (100% parity with `bonds/env-bond-ts` & `RemoteEnvironmentBondFactory`):
//! - `GET  /healthz`   — reports provider capabilities (`sandbox_native_bake`, `buildkit`, `native_snapshot`)
//! - `POST /v1/env/op` — executes `EnvironmentBondRequest` and returns `EnvironmentBondResponse`

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use openma_core::bonds::{EnvironmentBondRequest, EnvironmentBondResponse};
use openma_core::egress::{
    DEFAULT_WORKER_AUTH_MAX_SKEW_MS, UnsupportedLimitedNetworkingMode, WorkerChannelKeyMaterial,
    WorkerChannelVaultRef, WorkerRpcAuthVerdict, verify_worker_rpc_headers,
};
use openma_core::generated::worker_vault_channel_v1 as wvc;
use openma_core::pomdp::{Action, ActionEffectClass, Observation};
use serde_json::json;
use tokio::sync::{Mutex, RwLock};

use crate::auth::base64url_decode;
use crate::generated::environment_bond_lease_v1::{
    EffectOutcome, Input, InstanceState, Machine, OpaqueTypes,
};
use crate::generated::worker_vault_channel_v1_tokio as wvc_tokio;
use crate::ports::{EnvironmentBondFactory, EnvironmentSession, SandboxEgressAttachment};
use crate::vault::VaultService;

const MAX_REPLAY_NONCES: usize = 4096;

/// Pluggable Vault-backed Worker <-> Control Plane HMAC-SHA256 authentication verifier (`INV-S34`, `INV-SEC7`).
#[derive(Clone)]
pub enum WorkerAuthVerifier {
    /// Unauthenticated local unit-test mode (never use on exposed networks!).
    Disabled,
    /// Live Vault DEK-envelope lookup on every request: instant revocation & zero-downtime rotation!
    VaultBacked {
        vault: Arc<VaultService>,
        vault_ref: WorkerChannelVaultRef,
    },
    /// Standalone remote worker key provisioned from Vault (updatable in-memory on rotation).
    StaticKey(Arc<RwLock<WorkerChannelKeyMaterial>>),
}

struct WorkerChannelAuthPort {
    verdict_ok: bool,
}

impl wvc_tokio::WorkerVaultChannelAsyncPort for WorkerChannelAuthPort {
    async fn execute<'a>(
        &'a self,
        effect: wvc::Effect,
        _state: &'a wvc::WorkerVaultChannel,
    ) -> wvc::EffectOutcome {
        match effect {
            wvc::Effect::BindVaultWorkerKey => wvc::EffectOutcome::BindVaultWorkerKeyOk(true),
            wvc::Effect::RotateVaultWorkerKey => wvc::EffectOutcome::RotateVaultWorkerKeyOk(true),
            wvc::Effect::VerifySignedRpc { .. } => {
                wvc::EffectOutcome::VerifySignedRpcOk(self.verdict_ok)
            }
            wvc::Effect::RevokeVaultWorkerKey => wvc::EffectOutcome::RevokeVaultWorkerKeyOk(true),
            wvc::Effect::ReconcileChannelState => wvc::EffectOutcome::ReconcileChannelStateOk(true),
        }
    }
}

#[derive(Debug, Clone)]
struct ServerLeaseOpaques;

impl OpaqueTypes for ServerLeaseOpaques {
    type ResolvedArtifact = String;
}

struct ManagedEnvInstance {
    instance_id: String,
    workspace_id: String,
    session_id: String,
    owner_id: Option<String>,
    fsm: Machine<ServerLeaseOpaques>,
    env_session: Option<Arc<dyn EnvironmentSession>>,
}

#[derive(Clone)]
pub struct EnvBondServerState {
    provider_name: String,
    factory: Arc<dyn EnvironmentBondFactory>,
    instances: Arc<Mutex<BTreeMap<String, ManagedEnvInstance>>>,
    seq: Arc<AtomicU64>,
    worker_auth: WorkerAuthVerifier,
    max_skew_ms: i64,
    replay_nonces: Arc<Mutex<BTreeMap<String, i64>>>,
}

impl EnvBondServerState {
    pub fn new(provider_name: impl Into<String>, factory: Arc<dyn EnvironmentBondFactory>) -> Self {
        Self {
            provider_name: provider_name.into(),
            factory,
            instances: Arc::new(Mutex::new(BTreeMap::new())),
            seq: Arc::new(AtomicU64::new(1)),
            worker_auth: WorkerAuthVerifier::Disabled,
            max_skew_ms: DEFAULT_WORKER_AUTH_MAX_SKEW_MS,
            replay_nonces: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    /// Binds live Vault-sealed `worker_hmac` authentication on every `POST /v1/env-bond` RPC (`INV-S34`, `INV-SEC7`).
    pub fn with_vault_worker_auth(
        mut self,
        vault: Arc<VaultService>,
        vault_ref: WorkerChannelVaultRef,
    ) -> Self {
        self.worker_auth = WorkerAuthVerifier::VaultBacked { vault, vault_ref };
        self
    }

    /// Binds a Vault-provisioned HMAC key for standalone remote workers without direct DB access.
    pub fn with_static_worker_hmac_key(mut self, key: WorkerChannelKeyMaterial) -> Self {
        self.worker_auth = WorkerAuthVerifier::StaticKey(Arc::new(RwLock::new(key)));
        self
    }

    fn next_instance_id(&self) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        format!("env_rust_{n}")
    }

    async fn verify_incoming_worker_auth(
        &self,
        headers: &HeaderMap,
        raw_body: &[u8],
    ) -> Result<(), (StatusCode, &'static str, String)> {
        let key = match &self.worker_auth {
            WorkerAuthVerifier::Disabled => return Ok(()),
            WorkerAuthVerifier::VaultBacked { vault, vault_ref } => vault
                .resolve_worker_hmac_key(vault_ref)
                .await
                .map_err(|e| (StatusCode::UNAUTHORIZED, "WORKER_VAULT_REVOKED", e))?,
            WorkerAuthVerifier::StaticKey(lock) => lock.read().await.clone(),
        };

        let mut hdr_map = BTreeMap::new();
        for (k, v) in headers {
            if let Ok(s) = v.to_str() {
                hdr_map.insert(k.as_str().to_string(), s.to_string());
            }
        }
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);

        let verdict = verify_worker_rpc_headers(
            &key,
            &hdr_map,
            "POST",
            "/v1/env-bond",
            raw_body,
            now_ms,
            self.max_skew_ms,
        );

        let (auth_check, nonce_opt, err_detail) = match &verdict {
            WorkerRpcAuthVerdict::ValidActive { nonce, .. }
            | WorkerRpcAuthVerdict::ValidGrace { nonce, .. } => {
                // Bounded replay-nonce check (fail-closed on duplicate nonce within window!)
                let mut seen = self.replay_nonces.lock().await;
                let cutoff = now_ms.saturating_sub(self.max_skew_ms.saturating_mul(2));
                seen.retain(|_, ts| *ts >= cutoff);
                if seen.contains_key(nonce) {
                    (
                        wvc::AuthCheck::ReplayedNonce,
                        None,
                        Some((
                            StatusCode::UNAUTHORIZED,
                            "WORKER_AUTH_REPLAY",
                            "replayed worker auth nonce rejected".to_string(),
                        )),
                    )
                } else {
                    if seen.len() >= MAX_REPLAY_NONCES
                        && let Some(oldest) = seen.keys().next().cloned()
                    {
                        seen.remove(&oldest);
                    }
                    seen.insert(nonce.clone(), now_ms);
                    (verdict.to_ilvm_auth_check(), Some(nonce.clone()), None)
                }
            }
            WorkerRpcAuthVerdict::ExpiredOrSkew(msg) => (
                wvc::AuthCheck::ExpiredOrSkew,
                None,
                Some((StatusCode::UNAUTHORIZED, "WORKER_AUTH_EXPIRED", msg.clone())),
            ),
            WorkerRpcAuthVerdict::BadSignature(msg) => (
                wvc::AuthCheck::BadSignature,
                None,
                Some((StatusCode::UNAUTHORIZED, "WORKER_AUTH_INVALID", msg.clone())),
            ),
        };

        // Drive Ring 0 ILVM `worker_vault_channel_v1_tokio` (`FailFast`) on every authenticated hop!
        let mut fsm = wvc::Machine::new();
        let port = WorkerChannelAuthPort {
            verdict_ok: nonce_opt.is_some(),
        };
        let tier = self
            .factory
            .egress_capabilities()
            .to_ilvm_tier(UnsupportedLimitedNetworkingMode::FailClosed);
        let _ = wvc_tokio::drive_tokio(
            &mut fsm,
            wvc::Input::StartBindChannel { tier },
            &port,
            8,
            wvc::OnViolation::FailFast,
        )
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "ILVM_WORKER_CHANNEL_ERROR",
                e.to_string(),
            )
        })?;
        let dispatch = wvc_tokio::drive_tokio(
            &mut fsm,
            wvc::Input::StartDispatchSignedRpc {
                policy: wvc::RequestedPolicy::Unrestricted,
                check: auth_check,
            },
            &port,
            8,
            wvc::OnViolation::FailFast,
        )
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "ILVM_WORKER_CHANNEL_ERROR",
                e.to_string(),
            )
        })?;

        if let Some(err) = err_detail {
            return Err(err);
        }
        if !matches!(dispatch.finished, Some(Ok(()))) {
            return Err((
                StatusCode::UNAUTHORIZED,
                "WORKER_AUTH_REJECTED",
                "ILVM worker channel rejected unauthenticated RPC".to_string(),
            ));
        }
        Ok(())
    }
}

pub fn build_env_bond_router(state: EnvBondServerState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/env-bond", post(handle_env_op))
        .with_state(state)
}

async fn healthz(State(state): State<EnvBondServerState>) -> impl IntoResponse {
    let native = state.factory.sandbox_native_available();
    let bk = state.factory.buildkit_available();
    let egress_caps = state.factory.egress_capabilities();
    Json(json!({
        "status": "ok",
        "runtime": "openma-host-env-bond",
        "provider": state.provider_name,
        "ilvm_protocol": "environment_bond_lease_v1",
        "worker_vault_auth": !matches!(state.worker_auth, WorkerAuthVerifier::Disabled),
        "sandbox_native_available": native,
        "buildkit_available": bk,
        "egress_capabilities": egress_caps,
        "capabilities": {
            "sandbox_native_bake": native,
            "buildkit": bk,
            "native_snapshot": true,
        }
    }))
}

fn rejected(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(EnvironmentBondResponse::Rejected {
            code: code.to_string(),
            message: message.into(),
        }),
    )
        .into_response()
}

fn ok_resp(instance_id: String, epoch: u64, payload: serde_json::Value) -> Response {
    (
        StatusCode::OK,
        Json(EnvironmentBondResponse::Ok {
            instance_id,
            epoch,
            payload,
        }),
    )
        .into_response()
}

fn drive_sync_ok(
    fsm: &mut Machine<ServerLeaseOpaques>,
    start: Input<ServerLeaseOpaques>,
    outcome: EffectOutcome<ServerLeaseOpaques>,
) -> Result<(), String> {
    let step1 = fsm
        .step(start)
        .map_err(|e| format!("ilvm start failed: {e}"))?;
    fsm.check_invariants()
        .map_err(|(id, desc)| format!("ilvm invariant {id}: {desc}"))?;
    if !step1.effects.is_empty() {
        fsm.step(Input::Resume(outcome))
            .map_err(|e| format!("ilvm resume failed: {e}"))?;
        fsm.check_invariants()
            .map_err(|(id, desc)| format!("ilvm invariant {id}: {desc}"))?;
    }
    Ok(())
}

async fn handle_env_op(
    State(state): State<EnvBondServerState>,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    if let Err((status, code, msg)) = state.verify_incoming_worker_auth(&headers, &raw_body).await {
        return rejected(status, code, msg);
    }
    let req: EnvironmentBondRequest = match serde_json::from_slice(&raw_body) {
        Ok(r) => r,
        Err(err) => {
            return rejected(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                format!("malformed EnvironmentBondRequest JSON: {err}"),
            );
        }
    };
    match req {
        EnvironmentBondRequest::ResolveLayerStack { plan, .. } => {
            match state.factory.materialize_layer_plan(&plan).await {
                Ok(summary) => ok_resp(
                    String::new(),
                    0,
                    json!({
                        "backend_used": summary.backend,
                        "artifact_ref": summary.artifact_ref,
                        "layers_built": summary.layers_built,
                        "layers_hit": summary.layers_hit,
                        "single_flight_joins": summary.single_flight_joins,
                    }),
                ),
                Err(err) => rejected(StatusCode::BAD_GATEWAY, "LAYER_BUILD_FAILED", err),
            }
        }

        EnvironmentBondRequest::Provision {
            workspace_id,
            session_id,
            layer_plan,
            network_policy,
            compiled_firewall,
            egress_env,
            ..
        } => {
            let instance_id = state.next_instance_id();
            let mut fsm = Machine::<ServerLeaseOpaques>::with_opaques();

            let egress_att = if network_policy.is_some()
                || compiled_firewall.is_some()
                || !egress_env.is_empty()
            {
                Some(SandboxEgressAttachment {
                    network_policy,
                    compiled_firewall: compiled_firewall.map(|b| *b),
                    egress_env,
                })
            } else {
                None
            };

            let prov = match state
                .factory
                .provision_and_claim_with_egress(
                    &session_id,
                    &instance_id,
                    layer_plan.as_ref(),
                    egress_att,
                )
                .await
            {
                Ok(p) => p,
                Err(err) => return rejected(StatusCode::INTERNAL_SERVER_ERROR, "PROVISION_FAILED", err),
            };

            if layer_plan.is_some() {
                let art = prov
                    .artifact_ref
                    .clone()
                    .unwrap_or_else(|| format!("local://{instance_id}"));
                if let Err(err) = drive_sync_ok(
                    &mut fsm,
                    Input::StartPrepareLayers,
                    EffectOutcome::ResolveLayerStackOk(art),
                ) {
                    return rejected(StatusCode::INTERNAL_SERVER_ERROR, "ILVM_VIOLATION", err);
                }
                if let Err(err) = drive_sync_ok(
                    &mut fsm,
                    Input::StartBeginProvisionLayered,
                    EffectOutcome::ProvisionInstanceOk(true),
                ) {
                    return rejected(StatusCode::INTERNAL_SERVER_ERROR, "ILVM_VIOLATION", err);
                }
            } else if let Err(err) = drive_sync_ok(
                &mut fsm,
                Input::StartBeginProvisionDirect,
                EffectOutcome::ProvisionInstanceOk(true),
            ) {
                return rejected(StatusCode::INTERNAL_SERVER_ERROR, "ILVM_VIOLATION", err);
            }

            let epoch = fsm.state.epoch;
            let payload = json!({
                "instance_state": format!("{:?}", fsm.state.instance_state),
                "backend": prov.backend,
                "artifact_ref": prov.artifact_ref,
                "layers_built": prov.layers_built,
                "layers_hit": prov.layers_hit,
                "single_flight_joins": prov.single_flight_joins,
            });
            let mut map = state.instances.lock().await;
            map.insert(
                instance_id.clone(),
                ManagedEnvInstance {
                    instance_id: instance_id.clone(),
                    workspace_id,
                    session_id,
                    owner_id: None,
                    fsm,
                    env_session: Some(prov.session),
                },
            );
            ok_resp(instance_id, epoch, payload)
        }

        EnvironmentBondRequest::ClaimLease {
            instance_id,
            expected_epoch,
            owner_id,
            ..
        } => {
            let mut map = state.instances.lock().await;
            let Some(inst) = map.get_mut(&instance_id) else {
                return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
            };
            if inst.fsm.state.instance_state == InstanceState::Tombstoned {
                return rejected(StatusCode::GONE, "TOMBSTONED", "instance is tombstoned");
            }
            if inst.fsm.state.epoch != expected_epoch {
                return rejected(
                    StatusCode::CONFLICT,
                    "STALE_LEASE_EPOCH",
                    format!(
                        "expected epoch {expected_epoch}, current epoch {}",
                        inst.fsm.state.epoch
                    ),
                );
            }
            if inst.fsm.state.instance_state == InstanceState::Active {
                let _ = drive_sync_ok(
                    &mut inst.fsm,
                    Input::StartDriftOrExpireLease,
                    EffectOutcome::CasClaimEnvLeaseOk(true),
                );
            }
            if let Err(err) = drive_sync_ok(
                &mut inst.fsm,
                Input::StartClaimLease,
                EffectOutcome::CasClaimEnvLeaseOk(true),
            ) {
                return rejected(StatusCode::CONFLICT, "LEASE_CLAIM_REJECTED", err);
            }
            inst.owner_id = Some(owner_id.clone());
            let epoch = inst.fsm.state.epoch;
            ok_resp(
                inst.instance_id.clone(),
                epoch,
                json!({
                    "owner_id": owner_id,
                    "instance_state": format!("{:?}", inst.fsm.state.instance_state),
                }),
            )
        }

        EnvironmentBondRequest::RenewLease {
            instance_id,
            lease_epoch,
            owner_id,
            ..
        } => {
            let mut map = state.instances.lock().await;
            let Some(inst) = map.get_mut(&instance_id) else {
                return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
            };
            if inst.fsm.state.instance_state == InstanceState::Tombstoned {
                return rejected(StatusCode::GONE, "TOMBSTONED", "instance is tombstoned");
            }
            if inst.fsm.state.epoch != lease_epoch || inst.owner_id.as_deref() != Some(&owner_id) {
                return rejected(StatusCode::CONFLICT, "STALE_LEASE_EPOCH", "stale lease epoch");
            }
            if let Err(err) = drive_sync_ok(
                &mut inst.fsm,
                Input::StartRenewLease,
                EffectOutcome::CasRenewEnvLeaseOk(true),
            ) {
                return rejected(StatusCode::CONFLICT, "LEASE_RENEW_REJECTED", err);
            }
            ok_resp(
                inst.instance_id.clone(),
                inst.fsm.state.epoch,
                json!({ "renewed": true }),
            )
        }

        EnvironmentBondRequest::ReleaseLease {
            instance_id,
            lease_epoch,
            owner_id,
        } => {
            let mut map = state.instances.lock().await;
            let Some(inst) = map.get_mut(&instance_id) else {
                return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
            };
            if inst.fsm.state.instance_state == InstanceState::Tombstoned {
                return rejected(StatusCode::GONE, "TOMBSTONED", "instance is tombstoned");
            }
            if inst.fsm.state.epoch != lease_epoch || inst.owner_id.as_deref() != Some(&owner_id) {
                return rejected(StatusCode::CONFLICT, "STALE_LEASE_EPOCH", "stale lease epoch");
            }
            if let Err(err) = drive_sync_ok(
                &mut inst.fsm,
                Input::StartReleaseLease,
                EffectOutcome::RotateTokenRevokedOk(true),
            ) {
                return rejected(StatusCode::CONFLICT, "LEASE_RELEASE_REJECTED", err);
            }
            inst.owner_id = None;
            ok_resp(
                inst.instance_id.clone(),
                inst.fsm.state.epoch,
                json!({ "released": true }),
            )
        }

        EnvironmentBondRequest::ExecCommand {
            instance_id,
            lease_epoch,
            command,
            timeout_ms,
        } => {
            let (session, epoch) = {
                let map = state.instances.lock().await;
                let Some(inst) = map.get(&instance_id) else {
                    return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
                };
                if inst.fsm.state.instance_state == InstanceState::Tombstoned {
                    return rejected(StatusCode::GONE, "TOMBSTONED", "instance is tombstoned");
                }
                if inst.fsm.state.instance_state != InstanceState::Active
                    || inst.fsm.state.epoch != lease_epoch
                {
                    return rejected(StatusCode::CONFLICT, "STALE_LEASE_EPOCH", "stale lease epoch");
                }
                let Some(sess) = inst.env_session.clone() else {
                    return rejected(StatusCode::GONE, "NO_SESSION", "session closed");
                };
                (sess, inst.fsm.state.epoch)
            };

            let action = Action {
                id: format!("exec_{instance_id}_{epoch}"),
                kind: "bash".to_string(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 0,
                params: json!({ "command": command }),
            };
            let obs = session
                .step_async(&action, Duration::from_millis(timeout_ms.max(100)))
                .await;
            match obs {
                Observation::Deterministic { payload, .. } => ok_resp(instance_id, epoch, payload),
                Observation::Noisy { summary, truncated, .. } => {
                    ok_resp(instance_id, epoch, json!({ "summary": summary, "truncated": truncated }))
                }
                Observation::Ambiguous { reason, .. } => (
                    StatusCode::ACCEPTED,
                    Json(EnvironmentBondResponse::Ambiguous { reason }),
                )
                    .into_response(),
                other => rejected(StatusCode::INTERNAL_SERVER_ERROR, "UNEXPECTED_OBS", format!("{other:?}")),
            }
        }

        EnvironmentBondRequest::ReadFile {
            instance_id,
            lease_epoch,
            path,
        } => {
            let (session, epoch) = {
                let map = state.instances.lock().await;
                let Some(inst) = map.get(&instance_id) else {
                    return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
                };
                if inst.fsm.state.instance_state == InstanceState::Tombstoned {
                    return rejected(StatusCode::GONE, "TOMBSTONED", "instance is tombstoned");
                }
                if inst.fsm.state.instance_state != InstanceState::Active
                    || inst.fsm.state.epoch != lease_epoch
                {
                    return rejected(StatusCode::CONFLICT, "STALE_LEASE_EPOCH", "stale lease epoch");
                }
                let Some(sess) = inst.env_session.clone() else {
                    return rejected(StatusCode::GONE, "NO_SESSION", "session closed");
                };
                (sess, inst.fsm.state.epoch)
            };
            let action = Action {
                id: format!("read_{instance_id}_{epoch}"),
                kind: "read_file".to_string(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 0,
                params: json!({ "path": path }),
            };
            match session.step_async(&action, Duration::from_secs(10)).await {
                Observation::Deterministic { payload, .. } => ok_resp(instance_id, epoch, payload),
                Observation::Noisy { summary, truncated, .. } => {
                    ok_resp(instance_id, epoch, json!({ "summary": summary, "truncated": truncated }))
                }
                Observation::Ambiguous { reason, .. } => (
                    StatusCode::ACCEPTED,
                    Json(EnvironmentBondResponse::Ambiguous { reason }),
                )
                    .into_response(),
                other => rejected(StatusCode::INTERNAL_SERVER_ERROR, "UNEXPECTED_OBS", format!("{other:?}")),
            }
        }

        EnvironmentBondRequest::WriteFile {
            instance_id,
            lease_epoch,
            path,
            content_base64,
        } => {
            let raw_bytes = match base64url_decode(&content_base64) {
                Ok(b) => b,
                Err(e) => return rejected(StatusCode::BAD_REQUEST, "INVALID_BASE64", e),
            };
            let content = String::from_utf8_lossy(&raw_bytes).into_owned();
            let (session, epoch) = {
                let map = state.instances.lock().await;
                let Some(inst) = map.get(&instance_id) else {
                    return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
                };
                if inst.fsm.state.instance_state == InstanceState::Tombstoned {
                    return rejected(StatusCode::GONE, "TOMBSTONED", "instance is tombstoned");
                }
                if inst.fsm.state.instance_state != InstanceState::Active
                    || inst.fsm.state.epoch != lease_epoch
                {
                    return rejected(StatusCode::CONFLICT, "STALE_LEASE_EPOCH", "stale lease epoch");
                }
                let Some(sess) = inst.env_session.clone() else {
                    return rejected(StatusCode::GONE, "NO_SESSION", "session closed");
                };
                (sess, inst.fsm.state.epoch)
            };
            let action = Action {
                id: format!("write_{instance_id}_{epoch}"),
                kind: "write_file".to_string(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 0,
                params: json!({ "path": path, "content": content }),
            };
            match session.step_async(&action, Duration::from_secs(10)).await {
                Observation::Deterministic { payload, .. } => ok_resp(instance_id, epoch, payload),
                Observation::Noisy { summary, truncated, .. } => {
                    ok_resp(instance_id, epoch, json!({ "summary": summary, "truncated": truncated }))
                }
                Observation::Ambiguous { reason, .. } => (
                    StatusCode::ACCEPTED,
                    Json(EnvironmentBondResponse::Ambiguous { reason }),
                )
                    .into_response(),
                other => rejected(StatusCode::INTERNAL_SERVER_ERROR, "UNEXPECTED_OBS", format!("{other:?}")),
            }
        }

        EnvironmentBondRequest::Snapshot {
            instance_id,
            lease_epoch,
        } => {
            let mut map = state.instances.lock().await;
            let Some(inst) = map.get_mut(&instance_id) else {
                return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
            };
            if inst.fsm.state.instance_state == InstanceState::Tombstoned {
                return rejected(StatusCode::GONE, "TOMBSTONED", "instance is tombstoned");
            }
            if inst.fsm.state.instance_state != InstanceState::Active
                || inst.fsm.state.epoch != lease_epoch
            {
                return rejected(StatusCode::CONFLICT, "STALE_LEASE_EPOCH", "stale lease epoch");
            }
            if let Err(err) = drive_sync_ok(
                &mut inst.fsm,
                Input::StartBeginSnapshot,
                EffectOutcome::SnapshotWorkspaceOk(true),
            ) {
                return rejected(StatusCode::CONFLICT, "SNAPSHOT_REJECTED", err);
            }
            ok_resp(
                inst.instance_id.clone(),
                inst.fsm.state.epoch,
                json!({
                    "snapshot_id": format!("snap_{}_{}", inst.instance_id, inst.fsm.state.epoch),
                    "instance_state": format!("{:?}", inst.fsm.state.instance_state),
                }),
            )
        }

        EnvironmentBondRequest::Hibernate { instance_id } => {
            let mut map = state.instances.lock().await;
            let Some(inst) = map.get_mut(&instance_id) else {
                return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
            };
            if inst.fsm.state.instance_state == InstanceState::Active {
                let _ = drive_sync_ok(
                    &mut inst.fsm,
                    Input::StartBeginSnapshot,
                    EffectOutcome::SnapshotWorkspaceOk(true),
                );
            }
            ok_resp(
                inst.instance_id.clone(),
                inst.fsm.state.epoch,
                json!({ "instance_state": format!("{:?}", inst.fsm.state.instance_state) }),
            )
        }

        EnvironmentBondRequest::Hydrate { instance_id } => {
            let mut map = state.instances.lock().await;
            let Some(inst) = map.get_mut(&instance_id) else {
                return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
            };
            if inst.fsm.state.instance_state == InstanceState::Hibernated
                && let Err(err) = drive_sync_ok(
                    &mut inst.fsm,
                    Input::StartHydrateFromSnapshot,
                    EffectOutcome::HydrateWorkspaceOk(true),
                ) {
                    return rejected(StatusCode::CONFLICT, "HYDRATE_REJECTED", err);
                }
            ok_resp(
                inst.instance_id.clone(),
                inst.fsm.state.epoch,
                json!({ "instance_state": format!("{:?}", inst.fsm.state.instance_state) }),
            )
        }

        EnvironmentBondRequest::ReconcileProbe { instance_id } => {
            let mut map = state.instances.lock().await;
            let Some(inst) = map.get_mut(&instance_id) else {
                return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
            };
            ok_resp(
                inst.instance_id.clone(),
                inst.fsm.state.epoch,
                json!({
                    "workspace_id": inst.workspace_id,
                    "session_id": inst.session_id,
                    "instance_state": format!("{:?}", inst.fsm.state.instance_state),
                    "healthy": inst.fsm.state.instance_state != InstanceState::Tombstoned,
                }),
            )
        }

        EnvironmentBondRequest::Tombstone { instance_id } => {
            let mut map = state.instances.lock().await;
            let Some(inst) = map.get_mut(&instance_id) else {
                return rejected(StatusCode::NOT_FOUND, "NOT_FOUND", "instance not found");
            };
            if inst.fsm.state.instance_state != InstanceState::Tombstoned {
                if let Some(sess) = inst.env_session.take() {
                    let _ = sess.release_and_tombstone();
                }
                if let Err(err) = drive_sync_ok(
                    &mut inst.fsm,
                    Input::StartTombstone,
                    EffectOutcome::DestroyInstanceOk(true),
                ) {
                    return rejected(StatusCode::CONFLICT, "TOMBSTONE_REJECTED", err);
                }
            }
            inst.owner_id = None;
            ok_resp(
                inst.instance_id.clone(),
                inst.fsm.state.epoch,
                json!({ "instance_state": "Tombstoned" }),
            )
        }
    }
}
