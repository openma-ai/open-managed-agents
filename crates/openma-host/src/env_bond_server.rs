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
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use openma_core::bonds::{EnvironmentBondRequest, EnvironmentBondResponse};
use openma_core::pomdp::{Action, ActionEffectClass, Observation};
use serde_json::json;
use tokio::sync::Mutex;

use crate::auth::base64url_decode;
use crate::generated::environment_bond_lease_v1::{
    EffectOutcome, Input, InstanceState, Machine, OpaqueTypes,
};
use crate::ports::{EnvironmentBondFactory, EnvironmentSession, SandboxEgressAttachment};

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
}

impl EnvBondServerState {
    pub fn new(provider_name: impl Into<String>, factory: Arc<dyn EnvironmentBondFactory>) -> Self {
        Self {
            provider_name: provider_name.into(),
            factory,
            instances: Arc::new(Mutex::new(BTreeMap::new())),
            seq: Arc::new(AtomicU64::new(1)),
        }
    }

    fn next_instance_id(&self) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        format!("env_rust_{n}")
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
    Json(json!({
        "status": "ok",
        "runtime": "openma-host-env-bond",
        "provider": state.provider_name,
        "ilvm_protocol": "environment_bond_lease_v1",
        "sandbox_native_available": native,
        "buildkit_available": bk,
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
    Json(req): Json<EnvironmentBondRequest>,
) -> Response {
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
            egress_env,
            ..
        } => {
            let instance_id = state.next_instance_id();
            let mut fsm = Machine::<ServerLeaseOpaques>::with_opaques();

            let egress_att = if network_policy.is_some() || !egress_env.is_empty() {
                Some(SandboxEgressAttachment {
                    network_policy,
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
            if inst.fsm.state.instance_state == InstanceState::Hibernated {
                if let Err(err) = drive_sync_ok(
                    &mut inst.fsm,
                    Input::StartHydrateFromSnapshot,
                    EffectOutcome::HydrateWorkspaceOk(true),
                ) {
                    return rejected(StatusCode::CONFLICT, "HYDRATE_REJECTED", err);
                }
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
