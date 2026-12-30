//! OpenMatter Proactive Autonomous Deployments & Runs Engine (`INV-S31`, `INV-L31`).
//!
//! Unifies v1's CMA Deployments (`/v1/deployments`, `/v1/deployment_runs`) directly into
//! OpenMatter (`bonds/matter`) alongside reactive IM channels:
//! - Every lifecycle transition (`pause`, `unpause`, `archive`, `trigger_run`, `finalize_failed_run`)
//!   is driven through the Z3 `PROVED_UNBOUNDED` ILVM Tokio adapter (`matter_deployment_v1_tokio`).
//! - Launches real CMA Sessions with `initial_events` (idempotent `dedupe_key`), `resources`,
//!   `vault_ids`, `budget`, and optional automatic `matter_channel_bindings` thread linkage.
//! - Auto-pauses with `FatalDependencyError` if a bound Agent or Environment was archived or deleted.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use openma_core::pomdp::format_iso8601_ms;
use openma_core::protocol::SessionRecord;
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadKey};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::contract::{
    MatterChannelBinding, MatterDeploymentChannelBinding, MatterDeploymentErrorDetail,
    MatterDeploymentPausedReason, MatterDeploymentRecord, MatterDeploymentRunError,
    MatterDeploymentRunRecord, MatterDeploymentSchedule, MatterDeploymentStatus,
    MatterDeploymentTriggerContext,
};
use crate::cron::plan_cron_schedule;
use crate::generated::matter_deployment_v1 as mdep;
use crate::generated::matter_deployment_v1_tokio::{MatterDeploymentAsyncPort, drive_tokio};
use crate::store::{MatterStore, MatterStoreError};

#[derive(Debug, Error)]
pub enum MatterDeploymentError {
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("store error: {0}")]
    Store(#[from] MatterStoreError),
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum AgentRefInput {
    Id(String),
    Pinned {
        id: String,
        #[serde(default)]
        version: Option<u64>,
    },
}

impl AgentRefInput {
    pub fn split(self) -> (String, Option<u64>) {
        match self {
            Self::Id(id) => (id, None),
            Self::Pinned { id, version } => (id, version),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ScheduleInput {
    #[serde(rename = "type", default = "default_cron_str")]
    pub schedule_type: String,
    pub expression: String,
    #[serde(default = "default_utc")]
    pub timezone: String,
}

fn default_cron_str() -> String {
    "cron".to_string()
}

fn default_utc() -> String {
    "UTC".to_string()
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateMatterDeploymentInput {
    #[serde(default)]
    pub deployment_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub agent: AgentRefInput,
    pub environment_id: String,
    pub initial_events: Vec<serde_json::Value>,
    #[serde(default)]
    pub resources: Vec<serde_json::Value>,
    #[serde(default)]
    pub vault_ids: Vec<String>,
    #[serde(default)]
    pub budget: Option<serde_json::Value>,
    #[serde(default)]
    pub metadata: Option<serde_json::Value>,
    #[serde(default)]
    pub schedule: Option<ScheduleInput>,
    #[serde(default)]
    pub channel_binding: Option<MatterDeploymentChannelBinding>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpdateMatterDeploymentInput {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<Option<String>>,
    #[serde(default)]
    pub agent: Option<AgentRefInput>,
    #[serde(default)]
    pub environment_id: Option<String>,
    #[serde(default)]
    pub initial_events: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    pub resources: Option<Vec<serde_json::Value>>,
    #[serde(default)]
    pub vault_ids: Option<Vec<String>>,
    #[serde(default)]
    pub budget: Option<Option<serde_json::Value>>,
    #[serde(default)]
    pub metadata: Option<serde_json::Value>,
    #[serde(default)]
    pub schedule: Option<Option<ScheduleInput>>,
    #[serde(default)]
    pub channel_binding: Option<Option<MatterDeploymentChannelBinding>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ListDeploymentsFilter {
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub include_archived: bool,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: usize,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ListDeploymentRunsFilter {
    #[serde(default)]
    pub deployment_id: Option<String>,
    #[serde(default)]
    pub has_error: Option<bool>,
    #[serde(default)]
    pub trigger_type: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct TickDeploymentsOutcome {
    pub workspace_id: String,
    pub checked_at_ms: i64,
    pub triggered_runs: Vec<serde_json::Value>,
}

#[derive(Debug, Clone)]
struct MatterDeploymentOpaques;

impl mdep::OpaqueTypes for MatterDeploymentOpaques {
    type LaunchedSession = String;
}

/// Validates a deployment's invariants against the compiled ILVM `matter_deployment_v1` checker.
pub fn check_deployment_invariants(rec: &MatterDeploymentRecord) -> Result<(), String> {
    let archived = rec.archived_at_ms.is_some();
    let deploy_status = if archived {
        mdep::DeployStatus::Archived
    } else if rec.status == MatterDeploymentStatus::Paused {
        mdep::DeployStatus::Paused
    } else {
        mdep::DeployStatus::Active
    };
    let pause_reason = if deploy_status == mdep::DeployStatus::Paused {
        match &rec.paused_reason {
            Some(MatterDeploymentPausedReason::Error { .. }) => {
                mdep::PauseReason::FatalDependencyError
            }
            _ => mdep::PauseReason::ManualPause,
        }
    } else {
        mdep::PauseReason::NoneReason
    };
    let state = mdep::MatterDeployment::<MatterDeploymentOpaques> {
        deploy_status,
        pause_reason,
        run_phase: mdep::RunPhase::Idle,
        trigger_kind: mdep::TriggerKind::Manual,
        deploy_revision: rec.revision.max(1),
        archived_rank: u64::from(archived),
        runs_admitted: 0,
        runs_launched: 0,
        runs_finalized: 0,
        launched_session: None,
        ambiguous_launch: false,
        fatal_dep_error: false,
    };
    state
        .check_invariants()
        .map_err(|(id, msg)| format!("{id}: {msg}"))
}

pub fn deployment_to_wire_json(rec: &MatterDeploymentRecord) -> serde_json::Value {
    serde_json::json!({
        "id": rec.id,
        "type": "deployment",
        "bond": "openmatter",
        "workspace_id": rec.workspace_id,
        "revision": rec.revision,
        "name": rec.name,
        "description": rec.description,
        "agent": {
            "id": rec.agent_id,
            "type": "agent",
            "version": rec.agent_version,
        },
        "environment_id": rec.environment_id,
        "status": rec.status.as_str(),
        "paused_reason": rec.paused_reason,
        "schedule": rec.schedule,
        "channel_binding": rec.channel_binding,
        "initial_events": rec.initial_events,
        "resources": rec.resources,
        "vault_ids": rec.vault_ids,
        "budget": rec.budget,
        "metadata": rec.metadata,
        "next_run_at": rec.next_run_at_ms.map(format_iso8601_ms),
        "last_run_at": rec.last_run_at_ms.map(format_iso8601_ms),
        "created_at": format_iso8601_ms(rec.created_at_ms),
        "updated_at": format_iso8601_ms(rec.updated_at_ms),
        "archived_at": rec.archived_at_ms.map(format_iso8601_ms),
    })
}

pub fn run_to_wire_json(run: &MatterDeploymentRunRecord) -> serde_json::Value {
    serde_json::json!({
        "id": run.id,
        "type": "deployment_run",
        "bond": "openmatter",
        "deployment_id": run.deployment_id,
        "deployment_revision": run.deployment_revision,
        "agent": {
            "id": run.agent_id,
            "type": "agent",
            "version": run.agent_version,
        },
        "trigger_context": run.trigger_context,
        "session_id": run.session_id,
        "error": run.error,
        "status": run.status,
        "created_at": format_iso8601_ms(run.created_at_ms),
        "updated_at": format_iso8601_ms(run.updated_at_ms),
    })
}

fn validate_definition(
    name: &str,
    initial_events: &[serde_json::Value],
    resources: &[serde_json::Value],
    metadata: &serde_json::Value,
) -> Result<(), MatterDeploymentError> {
    if name.is_empty() || name.len() > 255 || name.chars().any(|c| c.is_control()) {
        return Err(MatterDeploymentError::InvalidRequest(
            "Deployment name must contain 1 to 255 non-control characters".to_string(),
        ));
    }
    if initial_events.is_empty() || initial_events.len() > 50 {
        return Err(MatterDeploymentError::InvalidRequest(
            "Deployment initial_events must contain 1 to 50 events".to_string(),
        ));
    }
    if resources.len() > 500 {
        return Err(MatterDeploymentError::InvalidRequest(
            "Deployment resources may contain at most 500 items".to_string(),
        ));
    }
    if let Some(obj) = metadata.as_object() {
        if obj.len() > 16 {
            return Err(MatterDeploymentError::InvalidRequest(
                "Deployment metadata may contain at most 16 keys".to_string(),
            ));
        }
        for (k, v) in obj {
            if k.is_empty() || k.len() > 64 {
                return Err(MatterDeploymentError::InvalidRequest(
                    "Deployment metadata keys must contain 1 to 64 characters".to_string(),
                ));
            }
            if v.as_str().is_some_and(|s| s.len() > 512) {
                return Err(MatterDeploymentError::InvalidRequest(
                    "Deployment metadata values may contain at most 512 characters".to_string(),
                ));
            }
        }
    }
    Ok(())
}

fn machine_for_idle_deployment(
    rec: &MatterDeploymentRecord,
) -> mdep::Machine<MatterDeploymentOpaques> {
    let archived = rec.archived_at_ms.is_some();
    let deploy_status = if archived {
        mdep::DeployStatus::Archived
    } else if rec.status == MatterDeploymentStatus::Paused {
        mdep::DeployStatus::Paused
    } else {
        mdep::DeployStatus::Active
    };
    let pause_reason = if deploy_status == mdep::DeployStatus::Paused {
        match &rec.paused_reason {
            Some(MatterDeploymentPausedReason::Error { .. }) => {
                mdep::PauseReason::FatalDependencyError
            }
            _ => mdep::PauseReason::ManualPause,
        }
    } else {
        mdep::PauseReason::NoneReason
    };
    mdep::Machine::from_state(mdep::MatterDeployment {
        deploy_status,
        pause_reason,
        run_phase: mdep::RunPhase::Idle,
        trigger_kind: mdep::TriggerKind::Manual,
        deploy_revision: 1, // bounded BFS cursor; real revision tracked in `rec.revision`
        archived_rank: u64::from(archived),
        runs_admitted: 0,
        runs_launched: 0,
        runs_finalized: 0,
        launched_session: None,
        ambiguous_launch: false,
        fatal_dep_error: false,
    })
}

pub struct MatterDeploymentService<S: StoragePort + ?Sized, M: MatterStore + ?Sized> {
    kernel_store: Arc<S>,
    matter_store: Arc<M>,
    seq: AtomicU64,
}

impl<S: StoragePort + ?Sized, M: MatterStore + ?Sized> MatterDeploymentService<S, M> {
    pub fn new(kernel_store: Arc<S>, matter_store: Arc<M>) -> Self {
        Self {
            kernel_store,
            matter_store,
            seq: AtomicU64::new(1),
        }
    }

    fn next_id(&self, prefix: &str, now_ms: i64) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        format!("{prefix}_{now_ms}_{n}")
    }

    async fn resolve_active_dependencies(
        &self,
        workspace_id: &str,
        agent_id: &str,
        requested_version: Option<u64>,
        environment_id: &str,
    ) -> Result<u64, (String, String)> {
        let agent = self
            .kernel_store
            .get_agent(workspace_id, agent_id)
            .await
            .map_err(|e| ("unknown_error".to_string(), e.to_string()))?;
        let Some(agent) = agent else {
            return Err((
                "agent_archived_error".to_string(),
                format!("Agent `{agent_id}` was not found"),
            ));
        };
        if agent.archived_at_ms.is_some() {
            return Err((
                "agent_archived_error".to_string(),
                format!("Agent `{agent_id}` is archived"),
            ));
        }
        let version = requested_version.unwrap_or(agent.version.max(1));
        if let Ok(Some(env_bond)) = self.kernel_store.get_bond(workspace_id, environment_id).await
            && env_bond.kind == "environment_template"
            && env_bond.status == "archived"
        {
            return Err((
                "environment_archived_error".to_string(),
                format!("Environment `{environment_id}` is archived"),
            ));
        }
        Ok(version)
    }

    pub async fn create_deployment(
        &self,
        workspace_id: &str,
        input: CreateMatterDeploymentInput,
        now_ms: i64,
    ) -> Result<MatterDeploymentRecord, MatterDeploymentError> {
        let metadata = input.metadata.unwrap_or_else(|| serde_json::json!({}));
        validate_definition(&input.name, &input.initial_events, &input.resources, &metadata)?;
        if input.environment_id.trim().is_empty() {
            return Err(MatterDeploymentError::InvalidRequest(
                "environment_id cannot be empty".to_string(),
            ));
        }
        let (agent_id, requested_ver) = input.agent.split();
        if agent_id.trim().is_empty() {
            return Err(MatterDeploymentError::InvalidRequest(
                "agent id cannot be empty".to_string(),
            ));
        }
        let agent_version = self
            .resolve_active_dependencies(workspace_id, &agent_id, requested_ver, &input.environment_id)
            .await
            .map_err(|(_, msg)| MatterDeploymentError::NotFound(msg))?;

        let (schedule, next_run_at_ms) = match input.schedule {
            None => (None, None),
            Some(s) => {
                if s.schedule_type != "cron" {
                    return Err(MatterDeploymentError::InvalidRequest(format!(
                        "unsupported schedule type `{}`",
                        s.schedule_type
                    )));
                }
                let plan = plan_cron_schedule(&s.expression, &s.timezone, now_ms, 5)
                    .map_err(MatterDeploymentError::InvalidRequest)?;
                (
                    Some(MatterDeploymentSchedule {
                        schedule_type: "cron".to_string(),
                        expression: plan.expression,
                        timezone: plan.timezone,
                        last_run_at: None,
                        upcoming_runs_at: plan.upcoming_runs_at,
                    }),
                    Some(plan.next_run_at_ms),
                )
            }
        };

        let id = input
            .deployment_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| self.next_id("mdep", now_ms));
        let rec = MatterDeploymentRecord {
            workspace_id: workspace_id.to_string(),
            id,
            revision: 1,
            name: input.name,
            description: input.description,
            agent_id,
            agent_version,
            environment_id: input.environment_id,
            status: MatterDeploymentStatus::Active,
            paused_reason: None,
            schedule,
            channel_binding: input.channel_binding,
            initial_events: input.initial_events,
            resources: input.resources,
            vault_ids: input.vault_ids,
            budget: input.budget,
            metadata,
            next_run_at_ms,
            last_run_at_ms: None,
            archived_at_ms: None,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        };
        check_deployment_invariants(&rec).map_err(MatterDeploymentError::InvalidRequest)?;
        self.matter_store.insert_deployment(rec).await.map_err(Into::into)
    }

    pub async fn get_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
    ) -> Result<MatterDeploymentRecord, MatterDeploymentError> {
        if let Some(rec) = self
            .matter_store
            .get_deployment(workspace_id, deployment_id)
            .await?
        {
            return Ok(rec);
        }
        // Fallback for v1->v2 migrated rows stored in kernel `bonds` (`kind = "matter_deployment"`).
        if let Ok(Some(b)) = self.kernel_store.get_bond(workspace_id, deployment_id).await
            && b.kind == crate::store::MATTER_DEPLOYMENT_BOND_KIND
            && let Ok(rec) = serde_json::from_value::<MatterDeploymentRecord>(b.config)
        {
            return Ok(rec);
        }
        Err(MatterDeploymentError::NotFound(format!(
            "Deployment `{deployment_id}` was not found"
        )))
    }

    pub async fn list_deployments(
        &self,
        workspace_id: &str,
        filter: ListDeploymentsFilter,
    ) -> Result<(Vec<MatterDeploymentRecord>, Option<String>), MatterDeploymentError> {
        let mut all = self.matter_store.list_deployments(workspace_id).await?;
        let seen: std::collections::BTreeSet<String> = all.iter().map(|d| d.id.clone()).collect();
        if let Ok(bonds) = self.kernel_store.list_bonds(workspace_id).await {
            for b in bonds {
                if b.kind == crate::store::MATTER_DEPLOYMENT_BOND_KIND
                    && !seen.contains(&b.bond_id)
                    && let Ok(rec) = serde_json::from_value::<MatterDeploymentRecord>(b.config)
                {
                    all.push(rec);
                }
            }
        }
        all.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| b.id.cmp(&a.id))
        });
        let status_filter = match filter.status.as_deref() {
            Some(s) if !s.trim().is_empty() => {
                Some(MatterDeploymentStatus::parse(s).map_err(MatterDeploymentError::InvalidRequest)?)
            }
            _ => None,
        };
        all.retain(|d| {
            (filter.include_archived || d.archived_at_ms.is_none())
                && filter.agent_id.as_deref().is_none_or(|a| d.agent_id == a)
                && status_filter.is_none_or(|st| d.status == st)
        });
        let limit = filter.limit.unwrap_or(20).clamp(1, 100);
        let total = all.len();
        let slice: Vec<MatterDeploymentRecord> =
            all.into_iter().skip(filter.offset).take(limit).collect();
        let next_page = if filter.offset + slice.len() < total {
            Some((filter.offset + slice.len()).to_string())
        } else {
            None
        };
        Ok((slice, next_page))
    }

    pub async fn update_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        patch: UpdateMatterDeploymentInput,
        now_ms: i64,
    ) -> Result<MatterDeploymentRecord, MatterDeploymentError> {
        let cur = self.get_deployment(workspace_id, deployment_id).await?;
        if cur.archived_at_ms.is_some() {
            return Err(MatterDeploymentError::Conflict(format!(
                "Deployment `{deployment_id}` is archived and cannot be updated"
            )));
        }
        let expected_rev = cur.revision;
        let mut next = cur.clone();
        if let Some(name) = patch.name {
            next.name = name;
        }
        if let Some(desc) = patch.description {
            next.description = desc;
        }
        if let Some(agent_ref) = patch.agent {
            let (aid, ver) = agent_ref.split();
            let resolved = self
                .resolve_active_dependencies(workspace_id, &aid, ver, &next.environment_id)
                .await
                .map_err(|(_, msg)| MatterDeploymentError::NotFound(msg))?;
            next.agent_id = aid;
            next.agent_version = resolved;
        }
        if let Some(env_id) = patch.environment_id {
            next.environment_id = env_id;
        }
        if let Some(events) = patch.initial_events {
            next.initial_events = events;
        }
        if let Some(res) = patch.resources {
            next.resources = res;
        }
        if let Some(vids) = patch.vault_ids {
            next.vault_ids = vids;
        }
        if let Some(b) = patch.budget {
            next.budget = b;
        }
        if let Some(meta) = patch.metadata {
            next.metadata = meta;
        }
        if let Some(sched_opt) = patch.schedule {
            match sched_opt {
                None => {
                    next.schedule = None;
                    next.next_run_at_ms = None;
                }
                Some(s) => {
                    let plan = plan_cron_schedule(&s.expression, &s.timezone, now_ms, 5)
                        .map_err(MatterDeploymentError::InvalidRequest)?;
                    next.schedule = Some(MatterDeploymentSchedule {
                        schedule_type: "cron".to_string(),
                        expression: plan.expression,
                        timezone: plan.timezone,
                        last_run_at: next.schedule.as_ref().and_then(|x| x.last_run_at.clone()),
                        upcoming_runs_at: plan.upcoming_runs_at,
                    });
                    next.next_run_at_ms = Some(plan.next_run_at_ms);
                }
            }
        }
        if let Some(cb) = patch.channel_binding {
            next.channel_binding = cb;
        }
        validate_definition(&next.name, &next.initial_events, &next.resources, &next.metadata)?;
        next.revision = expected_rev + 1;
        next.updated_at_ms = now_ms;
        check_deployment_invariants(&next).map_err(MatterDeploymentError::InvalidRequest)?;
        self.matter_store
            .replace_deployment(expected_rev, next)
            .await
            .map_err(|e| match e {
                MatterStoreError::RevisionConflict { .. } => {
                    MatterDeploymentError::Conflict(e.to_string())
                }
                other => MatterDeploymentError::Store(other),
            })
    }

    async fn drive_state_change(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        input: mdep::Input<MatterDeploymentOpaques>,
        mutate: impl FnOnce(&mut MatterDeploymentRecord, i64),
        now_ms: i64,
    ) -> Result<MatterDeploymentRecord, MatterDeploymentError> {
        let cur = self.get_deployment(workspace_id, deployment_id).await?;
        let expected_rev = cur.revision;
        let mut machine = machine_for_idle_deployment(&cur);
        let mut next = cur;
        mutate(&mut next, now_ms);
        next.revision = expected_rev + 1;
        next.updated_at_ms = now_ms;

        struct StateChangePort<'a, M: MatterStore + ?Sized> {
            matter_store: &'a M,
            expected_rev: u64,
            pending: Mutex<Option<MatterDeploymentRecord>>,
            saved: Mutex<Option<MatterDeploymentRecord>>,
            last_err: Mutex<Option<MatterDeploymentError>>,
        }

        impl<M: MatterStore + ?Sized> MatterDeploymentAsyncPort<MatterDeploymentOpaques>
            for StateChangePort<'_, M>
        {
            async fn execute(
                &self,
                effect: mdep::Effect,
                _state: &mdep::MatterDeployment<MatterDeploymentOpaques>,
            ) -> mdep::EffectOutcome<MatterDeploymentOpaques> {
                match effect {
                    mdep::Effect::PersistDeploymentState => {
                        let rec = match self.pending.lock().ok().and_then(|g| g.clone()) {
                            Some(r) => r,
                            None => return mdep::EffectOutcome::Rejected,
                        };
                        if let Err(msg) = check_deployment_invariants(&rec) {
                            if let Ok(mut g) = self.last_err.lock() {
                                *g = Some(MatterDeploymentError::InvalidRequest(msg));
                            }
                            return mdep::EffectOutcome::Rejected;
                        }
                        match self
                            .matter_store
                            .replace_deployment(self.expected_rev, rec)
                            .await
                        {
                            Ok(saved) => {
                                if let Ok(mut g) = self.saved.lock() {
                                    *g = Some(saved);
                                }
                                mdep::EffectOutcome::PersistDeploymentStateOk(true)
                            }
                            Err(e) => {
                                if let Ok(mut g) = self.last_err.lock() {
                                    *g = Some(match e {
                                        MatterStoreError::RevisionConflict { .. } => {
                                            MatterDeploymentError::Conflict(e.to_string())
                                        }
                                        other => MatterDeploymentError::Store(other),
                                    });
                                }
                                mdep::EffectOutcome::Rejected
                            }
                        }
                    }
                    _ => mdep::EffectOutcome::Rejected,
                }
            }
        }

        let port = StateChangePort {
            matter_store: self.matter_store.as_ref(),
            expected_rev,
            pending: Mutex::new(Some(next)),
            saved: Mutex::new(None),
            last_err: Mutex::new(None),
        };
        let out = drive_tokio(&mut machine, input, &port, 8, mdep::OnViolation::FailFast)
            .await
            .map_err(|msg| MatterDeploymentError::Conflict(msg.to_string()))?;
        if matches!(out.finished, Some(Ok(()))) {
            return port
                .saved
                .lock()
                .ok()
                .and_then(|mut g| g.take())
                .ok_or_else(|| {
                    MatterDeploymentError::Conflict("deployment update missing saved record".to_string())
                });
        }
        Err(port
            .last_err
            .lock()
            .ok()
            .and_then(|mut g| g.take())
            .unwrap_or_else(|| MatterDeploymentError::Conflict("deployment transition rejected".to_string())))
    }

    pub async fn pause_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        now_ms: i64,
    ) -> Result<MatterDeploymentRecord, MatterDeploymentError> {
        let cur = self.get_deployment(workspace_id, deployment_id).await?;
        if cur.archived_at_ms.is_some() {
            return Err(MatterDeploymentError::Conflict(format!(
                "Deployment `{deployment_id}` is archived"
            )));
        }
        if cur.status == MatterDeploymentStatus::Paused {
            return Ok(cur);
        }
        self.drive_state_change(
            workspace_id,
            deployment_id,
            mdep::Input::StartPauseManual,
            |rec, _| {
                rec.status = MatterDeploymentStatus::Paused;
                rec.paused_reason = Some(MatterDeploymentPausedReason::Manual);
            },
            now_ms,
        )
        .await
    }

    pub async fn unpause_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        now_ms: i64,
    ) -> Result<MatterDeploymentRecord, MatterDeploymentError> {
        let cur = self.get_deployment(workspace_id, deployment_id).await?;
        if cur.archived_at_ms.is_some() {
            return Err(MatterDeploymentError::Conflict(format!(
                "Deployment `{deployment_id}` is archived and cannot be unpaused"
            )));
        }
        if cur.status == MatterDeploymentStatus::Active {
            return Ok(cur);
        }
        self.drive_state_change(
            workspace_id,
            deployment_id,
            mdep::Input::StartUnpause,
            |rec, now| {
                rec.status = MatterDeploymentStatus::Active;
                rec.paused_reason = None;
                if let Some(ref mut sched) = rec.schedule
                    && let Ok(plan) = plan_cron_schedule(&sched.expression, &sched.timezone, now, 5)
                {
                    sched.upcoming_runs_at = plan.upcoming_runs_at;
                    rec.next_run_at_ms = Some(plan.next_run_at_ms);
                }
            },
            now_ms,
        )
        .await
    }

    pub async fn archive_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        now_ms: i64,
    ) -> Result<MatterDeploymentRecord, MatterDeploymentError> {
        let cur = self.get_deployment(workspace_id, deployment_id).await?;
        if cur.archived_at_ms.is_some() {
            return Ok(cur);
        }
        self.drive_state_change(
            workspace_id,
            deployment_id,
            mdep::Input::StartArchiveDeployment,
            |rec, now| {
                rec.archived_at_ms = Some(now);
                rec.paused_reason = None;
                rec.next_run_at_ms = None;
            },
            now_ms,
        )
        .await
    }

    /// Triggers a Matter Deployment run (manual, cron schedule, or channel-initiated) driven by
    /// the compiled ILVM `matter_deployment_v1` Tokio adapter (`INV-S31`, `INV-L31`).
    pub async fn trigger_run(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        trigger_context: MatterDeploymentTriggerContext,
        now_ms: i64,
    ) -> Result<MatterDeploymentRunRecord, MatterDeploymentError> {
        let dep = self.get_deployment(workspace_id, deployment_id).await?;
        if dep.archived_at_ms.is_some() || dep.status != MatterDeploymentStatus::Active {
            return Err(MatterDeploymentError::Conflict(format!(
                "Deployment `{deployment_id}` is not active (archived={} status={})",
                dep.archived_at_ms.is_some(),
                dep.status.as_str()
            )));
        }

        let run_id = self.next_id("mrun", now_ms);
        let trigger_enum = match &trigger_context {
            MatterDeploymentTriggerContext::Manual => mdep::TriggerKind::Manual,
            MatterDeploymentTriggerContext::Schedule { .. } => mdep::TriggerKind::Schedule,
            MatterDeploymentTriggerContext::Channel { .. } => mdep::TriggerKind::Channel,
        };
        let mut machine = machine_for_idle_deployment(&dep);

        struct RunPort<'a, S: StoragePort + ?Sized, M: MatterStore + ?Sized> {
            svc: &'a MatterDeploymentService<S, M>,
            dep: MatterDeploymentRecord,
            run_id: String,
            trigger_context: MatterDeploymentTriggerContext,
            now_ms: i64,
            run_state: Mutex<MatterDeploymentRunRecord>,
            dep_error: Mutex<Option<MatterDeploymentRunError>>,
        }

        impl<S: StoragePort + ?Sized, M: MatterStore + ?Sized>
            MatterDeploymentAsyncPort<MatterDeploymentOpaques> for RunPort<'_, S, M>
        {
            async fn execute(
                &self,
                effect: mdep::Effect,
                _state: &mdep::MatterDeployment<MatterDeploymentOpaques>,
            ) -> mdep::EffectOutcome<MatterDeploymentOpaques> {
                match effect {
                    mdep::Effect::AdmitRunRecord { .. } => {
                        let run = self.run_state.lock().expect("lock run").clone();
                        match self.svc.matter_store.upsert_run(run).await {
                            Ok(_) => mdep::EffectOutcome::AdmitRunRecordOk(true),
                            Err(_) => mdep::EffectOutcome::Rejected,
                        }
                    }
                    mdep::Effect::LaunchKernelSession => {
                        // 1. Verify bound Agent & Environment are still active (fatal dep -> auto-pause).
                        if let Err((err_type, msg)) = self
                            .svc
                            .resolve_active_dependencies(
                                &self.dep.workspace_id,
                                &self.dep.agent_id,
                                Some(self.dep.agent_version),
                                &self.dep.environment_id,
                            )
                            .await
                        {
                            let mut paused_dep = self.dep.clone();
                            paused_dep.status = MatterDeploymentStatus::Paused;
                            paused_dep.paused_reason = Some(MatterDeploymentPausedReason::Error {
                                error: MatterDeploymentErrorDetail {
                                    error_type: err_type.clone(),
                                    message: Some(msg.clone()),
                                },
                            });
                            paused_dep.revision += 1;
                            paused_dep.updated_at_ms = self.now_ms;
                            let _ = self
                                .svc
                                .matter_store
                                .replace_deployment(self.dep.revision, paused_dep)
                                .await;
                            if let Ok(mut g) = self.dep_error.lock() {
                                *g = Some(MatterDeploymentRunError {
                                    error_type: err_type,
                                    message: msg,
                                });
                            }
                            return mdep::EffectOutcome::Rejected;
                        }

                        // 2. Create CMA Session deterministically tagged with deployment + run metadata.
                        let session_id = format!("sess_{}", self.run_id);
                        let mut session_cfg = serde_json::json!({
                            "environment_id": self.dep.environment_id,
                            "deployment_id": self.dep.id,
                            "deployment_run_id": self.run_id,
                            "vault_ids": self.dep.vault_ids,
                            "resources": self.dep.resources,
                            "matter_trigger": self.trigger_context,
                        });
                        if let Some(ref b) = self.dep.budget
                            && let Some(obj) = session_cfg.as_object_mut()
                        {
                            obj.insert("budget".to_string(), b.clone());
                        }
                        if let Some(ref cb) = self.dep.channel_binding
                            && let Some(obj) = session_cfg.as_object_mut()
                        {
                            obj.insert(
                                "matter_channel".to_string(),
                                serde_json::to_value(cb).unwrap_or_else(|_| serde_json::json!({})),
                            );
                        }
                        let session_rec = SessionRecord {
                            workspace_id: self.dep.workspace_id.clone(),
                            session_id: session_id.clone(),
                            agent_id: self.dep.agent_id.clone(),
                            agent_version: self.dep.agent_version,
                            status: "active".to_string(),
                            config: session_cfg,
                            created_at_ms: self.now_ms,
                            updated_at_ms: self.now_ms,
                        };
                        if let Err(e) = self.svc.kernel_store.create_session(session_rec).await {
                            if let Ok(mut g) = self.dep_error.lock() {
                                *g = Some(MatterDeploymentRunError {
                                    error_type: "session_creation_rejected_error".to_string(),
                                    message: e.to_string(),
                                });
                            }
                            return mdep::EffectOutcome::Rejected;
                        }

                        // 3. Ensure `main` thread & append initial_events idempotently.
                        let key = ThreadKey::new(&self.dep.workspace_id, &session_id, "main");
                        if let Err(e) = self.svc.kernel_store.ensure_thread(&key, self.now_ms).await
                        {
                            if let Ok(mut g) = self.dep_error.lock() {
                                *g = Some(MatterDeploymentRunError {
                                    error_type: "unknown_error".to_string(),
                                    message: e.to_string(),
                                });
                            }
                            return mdep::EffectOutcome::Rejected;
                        }
                        let events: Vec<NewEventInput> = self
                            .dep
                            .initial_events
                            .iter()
                            .enumerate()
                            .map(|(idx, ev)| {
                                let event_type = ev
                                    .get("type")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("user.message")
                                    .to_string();
                                NewEventInput {
                                    event_id: format!("ev_{}_{idx}", self.run_id),
                                    event_type,
                                    dedupe_key: Some(format!("mdep:{}:init:{idx}", self.run_id)),
                                    payload: ev.clone(),
                                    is_user_input: true,
                                    created_at_ms: self.now_ms,
                                }
                            })
                            .collect();
                        if let Err(e) = self
                            .svc
                            .kernel_store
                            .append_user_events(&key, 0, &events, self.now_ms)
                            .await
                        {
                            if let Ok(mut g) = self.dep_error.lock() {
                                *g = Some(MatterDeploymentRunError {
                                    error_type: "unknown_error".to_string(),
                                    message: e.to_string(),
                                });
                            }
                            return mdep::EffectOutcome::Rejected;
                        }

                        // 4. Optional OpenMatter channel binding: link spawned session to external channel!
                        if let Some(ref cb) = self.dep.channel_binding {
                            let binding = MatterChannelBinding {
                                workspace_id: self.dep.workspace_id.clone(),
                                platform: cb.platform.clone(),
                                external_thread_id: cb.external_thread_id.clone(),
                                session_id: session_id.clone(),
                                thread_id: "main".to_string(),
                                agent_id: self.dep.agent_id.clone(),
                                metadata_json: serde_json::json!({
                                    "deployment_id": self.dep.id,
                                    "deployment_run_id": self.run_id,
                                })
                                .to_string(),
                                created_at_ms: self.now_ms,
                                updated_at_ms: self.now_ms,
                            };
                            let _ = self.svc.matter_store.get_or_create_binding(binding).await;
                        }

                        // 5. Update deployment last_run_at / upcoming schedule if active.
                        let mut updated_dep = self.dep.clone();
                        updated_dep.last_run_at_ms = Some(self.now_ms);
                        updated_dep.updated_at_ms = self.now_ms;
                        updated_dep.revision += 1;
                        if let Some(ref mut sched) = updated_dep.schedule {
                            sched.last_run_at = Some(format_iso8601_ms(self.now_ms));
                            if let Ok(plan) = plan_cron_schedule(
                                &sched.expression,
                                &sched.timezone,
                                self.now_ms,
                                5,
                            ) {
                                sched.upcoming_runs_at = plan.upcoming_runs_at;
                                updated_dep.next_run_at_ms = Some(plan.next_run_at_ms);
                            }
                        }
                        let _ = self
                            .svc
                            .matter_store
                            .replace_deployment(self.dep.revision, updated_dep)
                            .await;

                        if let Ok(mut g) = self.run_state.lock() {
                            g.session_id = Some(session_id.clone());
                            g.status = "launched".to_string();
                            g.updated_at_ms = self.now_ms;
                        }
                        mdep::EffectOutcome::LaunchKernelSessionOk(session_id)
                    }
                    mdep::Effect::FinalizeRunRecord { succeeded } => {
                        let mut run = self.run_state.lock().expect("lock run").clone();
                        if !succeeded {
                            run.error = self.dep_error.lock().ok().and_then(|g| g.clone()).or_else(
                                || {
                                    Some(MatterDeploymentRunError {
                                        error_type: "unknown_error".to_string(),
                                        message: "deployment run failed".to_string(),
                                    })
                                },
                            );
                            run.status = "failed".to_string();
                        } else {
                            run.status = "launched".to_string();
                        }
                        run.updated_at_ms = self.now_ms;
                        if let Ok(mut g) = self.run_state.lock() {
                            *g = run.clone();
                        }
                        match self.svc.matter_store.upsert_run(run).await {
                            Ok(_) => mdep::EffectOutcome::FinalizeRunRecordOk(true),
                            Err(_) => mdep::EffectOutcome::Rejected,
                        }
                    }
                    mdep::Effect::ProbeLaunchedSession => {
                        let sid = format!("sess_{}", self.run_id);
                        let found = self
                            .svc
                            .kernel_store
                            .get_session(&self.dep.workspace_id, &sid)
                            .await
                            .ok()
                            .flatten()
                            .is_some();
                        mdep::EffectOutcome::ProbeLaunchedSessionOk(found)
                    }
                    mdep::Effect::PersistDeploymentState => mdep::EffectOutcome::Rejected,
                }
            }
        }

        let initial_run = MatterDeploymentRunRecord {
            workspace_id: workspace_id.to_string(),
            id: run_id.clone(),
            deployment_id: dep.id.clone(),
            deployment_revision: dep.revision,
            agent_id: dep.agent_id.clone(),
            agent_version: dep.agent_version,
            trigger_context: trigger_context.clone(),
            session_id: None,
            error: None,
            status: "admitting".to_string(),
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        };

        let port = RunPort {
            svc: self,
            dep,
            run_id,
            trigger_context,
            now_ms,
            run_state: Mutex::new(initial_run),
            dep_error: Mutex::new(None),
        };

        let first = drive_tokio(
            &mut machine,
            mdep::Input::StartTriggerRun {
                trigger: trigger_enum,
            },
            &port,
            12,
            mdep::OnViolation::FailFast,
        )
        .await
        .map_err(|msg| MatterDeploymentError::Conflict(msg.to_string()))?;

        // If a fatal dependency error occurred, ILVM transitioned to `FinalizingRun` with
        // `fatal_dep_error = true` — now execute the paired `finalize_failed_run` flow!
        if machine.state.run_phase == mdep::RunPhase::FinalizingRun && machine.state.fatal_dep_error
        {
            let _ = drive_tokio(
                &mut machine,
                mdep::Input::StartFinalizeFailedRun,
                &port,
                8,
                mdep::OnViolation::FailFast,
            )
            .await
            .map_err(|msg| MatterDeploymentError::Conflict(msg.to_string()))?;
        } else if !matches!(first.finished, Some(Ok(())))
            && machine.state.run_phase == mdep::RunPhase::NeedsReconcile
        {
            let _ = drive_tokio(
                &mut machine,
                mdep::Input::StartReconcileAmbiguousLaunch,
                &port,
                8,
                mdep::OnViolation::FailFast,
            )
            .await
            .map_err(|msg| MatterDeploymentError::Conflict(msg.to_string()))?;
        }

        let final_run = port.run_state.lock().expect("lock run").clone();
        Ok(final_run)
    }

    /// Scans all active scheduled Matter Deployments due at `<= now_ms` in `workspace_id`
    /// and triggers each cleanly via `TriggerKind::Schedule`.
    pub async fn tick_due_deployments(
        &self,
        workspace_id: &str,
        now_ms: i64,
    ) -> Result<TickDeploymentsOutcome, MatterDeploymentError> {
        let due = self
            .matter_store
            .list_due_deployments(workspace_id, now_ms)
            .await?;
        let mut triggered_runs = Vec::with_capacity(due.len());
        for dep in due {
            let scheduled_ms = dep.next_run_at_ms.unwrap_or(now_ms);
            if let Ok(run) = self
                .trigger_run(
                    workspace_id,
                    &dep.id,
                    MatterDeploymentTriggerContext::Schedule {
                        scheduled_at: format_iso8601_ms(scheduled_ms),
                    },
                    now_ms,
                )
                .await
            {
                triggered_runs.push(run_to_wire_json(&run));
            }
        }
        Ok(TickDeploymentsOutcome {
            workspace_id: workspace_id.to_string(),
            checked_at_ms: now_ms,
            triggered_runs,
        })
    }

    pub async fn get_run(
        &self,
        workspace_id: &str,
        run_id: &str,
    ) -> Result<MatterDeploymentRunRecord, MatterDeploymentError> {
        if let Some(run) = self.matter_store.get_run(workspace_id, run_id).await? {
            return Ok(run);
        }
        if let Ok(Some(b)) = self.kernel_store.get_bond(workspace_id, run_id).await
            && b.kind == crate::store::MATTER_DEPLOYMENT_RUN_BOND_KIND
            && let Ok(run) = serde_json::from_value::<MatterDeploymentRunRecord>(b.config)
        {
            return Ok(run);
        }
        Err(MatterDeploymentError::NotFound(format!(
            "Deployment run `{run_id}` was not found"
        )))
    }

    pub async fn list_runs(
        &self,
        workspace_id: &str,
        filter: ListDeploymentRunsFilter,
    ) -> Result<(Vec<MatterDeploymentRunRecord>, Option<String>), MatterDeploymentError> {
        let mut all = self.matter_store.list_runs(workspace_id).await?;
        let seen: std::collections::BTreeSet<String> = all.iter().map(|r| r.id.clone()).collect();
        if let Ok(bonds) = self.kernel_store.list_bonds(workspace_id).await {
            for b in bonds {
                if b.kind == crate::store::MATTER_DEPLOYMENT_RUN_BOND_KIND
                    && !seen.contains(&b.bond_id)
                    && let Ok(run) = serde_json::from_value::<MatterDeploymentRunRecord>(b.config)
                {
                    all.push(run);
                }
            }
        }
        all.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| b.id.cmp(&a.id))
        });
        all.retain(|r| {
            filter
                .deployment_id
                .as_deref()
                .is_none_or(|d| r.deployment_id == d)
                && filter.has_error.is_none_or(|he| r.error.is_some() == he)
                && filter
                    .trigger_type
                    .as_deref()
                    .is_none_or(|tt| r.trigger_context.trigger_type() == tt)
        });
        let limit = filter.limit.unwrap_or(20).clamp(1, 100);
        let total = all.len();
        let slice: Vec<MatterDeploymentRunRecord> =
            all.into_iter().skip(filter.offset).take(limit).collect();
        let next_page = if filter.offset + slice.len() < total {
            Some((filter.offset + slice.len()).to_string())
        } else {
            None
        };
        Ok((slice, next_page))
    }
}
