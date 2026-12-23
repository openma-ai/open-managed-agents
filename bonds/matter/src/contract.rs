//! Pure contract & 4-dialect private DDL for the OpenMatter Channel Bond (`matter_channel_bindings`).
//!
//! Strictly lives outside the 16+2 Pure Kernel schema (`render_v2_kernel_ddl`),
//! obeys zero `FOREIGN KEY`, zero native `JSON`, `BIGINT` ms timestamps, and zero
//! physical `pk` leakage into secondary indexes or domain logic.

use openma_core::schema::SqlDialect;
use serde::{Deserialize, Serialize};

pub const MATTER_BOND_TABLES: [&str; 1] = ["matter_channel_bindings"];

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

/// Renders the 1-table private Matter Channel Bond DDL across PG, MySQL, SQLite, and Cloudflare D1.
pub fn render_matter_bond_ddl(dialect: SqlDialect) -> Vec<String> {
    let pk = dialect.pk_col();
    let k = dialect.key_str();
    let t = dialect.text_col();
    let s = dialect.table_suffix();

    if dialect == SqlDialect::Mysql {
        return vec![format!(
            "CREATE TABLE IF NOT EXISTS matter_channel_bindings (\n  {pk},\n  workspace_id {k} NOT NULL,\n  platform {k} NOT NULL,\n  external_thread_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  agent_id {k} NOT NULL,\n  metadata_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, platform, external_thread_id),\n  INDEX idx_mcb_session_thread (workspace_id, session_id, thread_id),\n  INDEX idx_mcb_created_order (workspace_id, created_at_ms, platform, external_thread_id)\n){s}"
        )];
    }

    vec![
        format!(
            "CREATE TABLE IF NOT EXISTS matter_channel_bindings (\n  {pk},\n  workspace_id {k} NOT NULL,\n  platform {k} NOT NULL,\n  external_thread_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  agent_id {k} NOT NULL,\n  metadata_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, platform, external_thread_id)\n){s}"
        ),
        "CREATE INDEX IF NOT EXISTS idx_mcb_session_thread ON matter_channel_bindings (workspace_id, session_id, thread_id);".to_string(),
        "CREATE INDEX IF NOT EXISTS idx_mcb_created_order ON matter_channel_bindings (workspace_id, created_at_ms, platform, external_thread_id);".to_string(),
    ]
}
