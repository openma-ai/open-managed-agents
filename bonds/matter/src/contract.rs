//! Pure contract & 4-dialect private DDL for the OpenMatter Outer Bond:
//! - Reactive Channel Bridge (`matter_channel_bindings`, `INV-S27`, `INV-L27`)
//! - Proactive Autonomous Deployments & Runs (`matter_deployments`, `matter_deployment_runs`, `INV-S31`, `INV-L31`)
//!
//! Strictly lives outside the 16+2 Pure Kernel schema (`render_v2_kernel_ddl`),
//! obeys zero `FOREIGN KEY`, zero native `JSON`, `BIGINT` ms timestamps, and zero
//! physical `pk` leakage into secondary indexes or domain logic.

use openma_core::schema::SqlDialect;
use serde::{Deserialize, Serialize};

pub const MATTER_BOND_TABLES: [&str; 3] = [
    "matter_channel_bindings",
    "matter_deployments",
    "matter_deployment_runs",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatterChannelBinding {
    pub workspace_id: String,
    pub platform: String,
    pub external_thread_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub agent_id: String,
    pub metadata_json: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InboundMatterMessage {
    pub workspace_id: String,
    pub platform: String,
    pub external_thread_id: String,
    pub external_msg_id: String,
    pub sender_id: String,
    pub text: String,
    pub default_agent_id: String,
    pub received_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboundDeliveryResult {
    pub call_id: String,
    pub tool_name: String,
    pub external_msg_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatterDeploymentStatus {
    Active,
    Paused,
}

impl MatterDeploymentStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "active" => Ok(Self::Active),
            "paused" => Ok(Self::Paused),
            other => Err(format!("invalid deployment status `{other}`")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MatterDeploymentPausedReason {
    Manual,
    Error { error: MatterDeploymentErrorDetail },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatterDeploymentErrorDetail {
    #[serde(rename = "type")]
    pub error_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatterDeploymentSchedule {
    #[serde(rename = "type", default = "default_cron_type")]
    pub schedule_type: String,
    pub expression: String,
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    #[serde(default)]
    pub upcoming_runs_at: Vec<String>,
}

fn default_cron_type() -> String {
    "cron".to_string()
}

/// Optional Matter channel target so a scheduled/triggered deployment automatically binds
/// its launched CMA session into an external channel thread (`matter_channel_bindings`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatterDeploymentChannelBinding {
    pub platform: String,
    pub external_thread_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatterDeploymentRecord {
    pub workspace_id: String,
    pub id: String,
    pub revision: u64,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub agent_id: String,
    pub agent_version: u64,
    pub environment_id: String,
    pub status: MatterDeploymentStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_reason: Option<MatterDeploymentPausedReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<MatterDeploymentSchedule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_binding: Option<MatterDeploymentChannelBinding>,
    #[serde(default)]
    pub initial_events: Vec<serde_json::Value>,
    #[serde(default)]
    pub resources: Vec<serde_json::Value>,
    #[serde(default)]
    pub vault_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<serde_json::Value>,
    #[serde(default)]
    pub metadata: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MatterDeploymentTriggerContext {
    Manual,
    Schedule { scheduled_at: String },
    Channel { platform: String, external_thread_id: String },
}

impl MatterDeploymentTriggerContext {
    pub const fn trigger_type(&self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Schedule { .. } => "schedule",
            Self::Channel { .. } => "channel",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatterDeploymentRunError {
    #[serde(rename = "type")]
    pub error_type: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatterDeploymentRunRecord {
    pub workspace_id: String,
    pub id: String,
    pub deployment_id: String,
    pub deployment_revision: u64,
    pub agent_id: String,
    pub agent_version: u64,
    pub trigger_context: MatterDeploymentTriggerContext,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<MatterDeploymentRunError>,
    pub status: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Renders the 3-table private OpenMatter Bond DDL across PG, MySQL, SQLite, and Cloudflare D1.
pub fn render_matter_bond_ddl(dialect: SqlDialect) -> Vec<String> {
    let pk = dialect.pk_col();
    let k = dialect.key_str();
    let t = dialect.text_col();
    let s = dialect.table_suffix();

    if dialect == SqlDialect::Mysql {
        return vec![
            format!(
                "CREATE TABLE IF NOT EXISTS matter_channel_bindings (\n  {pk},\n  workspace_id {k} NOT NULL,\n  platform {k} NOT NULL,\n  external_thread_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  agent_id {k} NOT NULL,\n  metadata_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, platform, external_thread_id),\n  INDEX idx_mcb_session_thread (workspace_id, session_id, thread_id),\n  INDEX idx_mcb_created_order (workspace_id, created_at_ms, platform, external_thread_id)\n){s}"
            ),
            format!(
                "CREATE TABLE IF NOT EXISTS matter_deployments (\n  {pk},\n  workspace_id {k} NOT NULL,\n  deployment_id {k} NOT NULL,\n  revision BIGINT NOT NULL,\n  agent_id {k} NOT NULL,\n  status {k} NOT NULL,\n  next_run_at_ms BIGINT,\n  archived_at_ms BIGINT,\n  document_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, deployment_id),\n  INDEX idx_mdep_due_schedule (workspace_id, status, next_run_at_ms, deployment_id),\n  INDEX idx_mdep_created_order (workspace_id, created_at_ms, deployment_id)\n){s}"
            ),
            format!(
                "CREATE TABLE IF NOT EXISTS matter_deployment_runs (\n  {pk},\n  workspace_id {k} NOT NULL,\n  run_id {k} NOT NULL,\n  deployment_id {k} NOT NULL,\n  trigger_type {k} NOT NULL,\n  has_error BIGINT NOT NULL,\n  document_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, run_id),\n  INDEX idx_mdeprun_dep_order (workspace_id, deployment_id, created_at_ms, run_id),\n  INDEX idx_mdeprun_created_order (workspace_id, created_at_ms, run_id)\n){s}"
            ),
        ];
    }

    vec![
        format!(
            "CREATE TABLE IF NOT EXISTS matter_channel_bindings (\n  {pk},\n  workspace_id {k} NOT NULL,\n  platform {k} NOT NULL,\n  external_thread_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  agent_id {k} NOT NULL,\n  metadata_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, platform, external_thread_id)\n){s}"
        ),
        "CREATE INDEX IF NOT EXISTS idx_mcb_session_thread ON matter_channel_bindings (workspace_id, session_id, thread_id);".to_string(),
        "CREATE INDEX IF NOT EXISTS idx_mcb_created_order ON matter_channel_bindings (workspace_id, created_at_ms, platform, external_thread_id);".to_string(),
        format!(
            "CREATE TABLE IF NOT EXISTS matter_deployments (\n  {pk},\n  workspace_id {k} NOT NULL,\n  deployment_id {k} NOT NULL,\n  revision BIGINT NOT NULL,\n  agent_id {k} NOT NULL,\n  status {k} NOT NULL,\n  next_run_at_ms BIGINT,\n  archived_at_ms BIGINT,\n  document_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, deployment_id)\n){s}"
        ),
        "CREATE INDEX IF NOT EXISTS idx_mdep_due_schedule ON matter_deployments (workspace_id, status, next_run_at_ms, deployment_id);".to_string(),
        "CREATE INDEX IF NOT EXISTS idx_mdep_created_order ON matter_deployments (workspace_id, created_at_ms, deployment_id);".to_string(),
        format!(
            "CREATE TABLE IF NOT EXISTS matter_deployment_runs (\n  {pk},\n  workspace_id {k} NOT NULL,\n  run_id {k} NOT NULL,\n  deployment_id {k} NOT NULL,\n  trigger_type {k} NOT NULL,\n  has_error BIGINT NOT NULL,\n  document_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, run_id)\n){s}"
        ),
        "CREATE INDEX IF NOT EXISTS idx_mdeprun_dep_order ON matter_deployment_runs (workspace_id, deployment_id, created_at_ms, run_id);".to_string(),
        "CREATE INDEX IF NOT EXISTS idx_mdeprun_created_order ON matter_deployment_runs (workspace_id, created_at_ms, run_id);".to_string(),
    ]
}
