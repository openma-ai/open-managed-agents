//! Open Managed Agents v2 — Pure Kernel 16+2 SQL DDL Contract across PG, MySQL, SQLite, and D1.
//!
//! Iron rules verified by unit tests:
//! 1. Exactly 16 pure kernel business tables + 2 optional infra tables.
//! 2. Zero `FOREIGN KEY` / `REFERENCES` clauses across all 4 dialects.
//! 3. Physical surrogate `pk` on every table; NEVER used in secondary indexes, ordering, or cursors.
//! 4. MySQL indexed string keys use `VARCHAR(191)` with `utf8mb4_bin`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SqlDialect {
    Postgres,
    Mysql,
    Sqlite,
    D1,
}

pub const PURE_KERNEL_BUSINESS_TABLES: [&str; 16] = [
    "sessions",
    "session_events",
    "session_threads",
    "session_thread_leases",
    "agents",
    "agent_versions",
    "vaults",
    "credentials",
    "skills",
    "skill_versions",
    "files",
    "memory_stores",
    "memories",
    "memory_versions",
    "bonds",
    "usage_events",
];

pub const OPTIONAL_INFRA_TABLES: [&str; 2] = ["kv_entries", "leader_leases"];

impl SqlDialect {
    pub const fn is_compiled(self) -> bool {
        match self {
            Self::Postgres => cfg!(feature = "ddl-postgres"),
            Self::Mysql => cfg!(feature = "ddl-mysql"),
            Self::Sqlite => cfg!(feature = "ddl-sqlite"),
            Self::D1 => cfg!(feature = "ddl-d1"),
        }
    }

    pub const fn canonical_name(self) -> &'static str {
        match self {
            Self::Postgres => "postgres",
            Self::Mysql => "mysql",
            Self::Sqlite => "sqlite",
            Self::D1 => "d1",
        }
    }

    pub fn enabled_dialects() -> Vec<&'static str> {
        [Self::Postgres, Self::Mysql, Self::Sqlite, Self::D1]
            .into_iter()
            .filter(|d| d.is_compiled())
            .map(Self::canonical_name)
            .collect()
    }

    pub const fn pk_col(self) -> &'static str {
        match self {
            Self::Postgres => "pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY",
            Self::Mysql => "pk BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY",
            Self::Sqlite | Self::D1 => "pk INTEGER PRIMARY KEY AUTOINCREMENT",
        }
    }

    pub const fn key_str(self) -> &'static str {
        match self {
            Self::Mysql => "VARCHAR(191) COLLATE utf8mb4_bin",
            Self::Postgres | Self::Sqlite | Self::D1 => "TEXT",
        }
    }

    pub const fn text_col(self) -> &'static str {
        match self {
            Self::Mysql => "LONGTEXT",
            Self::Postgres | Self::Sqlite | Self::D1 => "TEXT",
        }
    }

    pub const fn medium_text_col(self) -> &'static str {
        match self {
            Self::Mysql => "MEDIUMTEXT",
            Self::Postgres | Self::Sqlite | Self::D1 => "TEXT",
        }
    }

    pub const fn table_suffix(self) -> &'static str {
        match self {
            Self::Mysql => " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;",
            Self::Postgres | Self::Sqlite | Self::D1 => ";",
        }
    }
}

/// Renders the canonical v2 Pure Kernel DDL statements (16 business + 2 optional infra tables)
/// for the requested SQL dialect, returning `Err` if that dialect was compiled out via Cargo features.
pub fn try_render_v2_kernel_ddl(dialect: SqlDialect) -> Result<Vec<String>, String> {
    if !dialect.is_compiled() {
        return Err(format!(
            "SQL dialect `{}` is disabled in this build (compile with feature `ddl-{}`)",
            dialect.canonical_name(),
            dialect.canonical_name()
        ));
    }
    Ok(render_v2_kernel_ddl_unchecked(dialect))
}

/// Renders the canonical v2 Pure Kernel DDL statements (16 business + 2 optional infra tables)
/// for the requested SQL dialect.
pub fn render_v2_kernel_ddl(dialect: SqlDialect) -> Vec<String> {
    try_render_v2_kernel_ddl(dialect).unwrap_or_else(|e| panic!("{e}"))
}

fn render_v2_kernel_ddl_unchecked(dialect: SqlDialect) -> Vec<String> {
    let pk = dialect.pk_col();
    let k = dialect.key_str();
    let t = dialect.text_col();
    let s = dialect.table_suffix();

    let mut stmts = Vec::new();
    // 1. sessions (static config snapshot, NO last_seq hotspot)
    stmts.push(format!(
        "CREATE TABLE IF NOT EXISTS sessions (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  agent_id {k} NOT NULL,\n  agent_version BIGINT NOT NULL,\n  config_json {t} NOT NULL,\n  status {k} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, session_id)\n){s}"
    ));
    // 2. session_events (100% append-only; per-thread contiguous thread_seq & thread-scoped dedupe)
    stmts.push(format!(
        "CREATE TABLE IF NOT EXISTS session_events (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  thread_seq BIGINT NOT NULL,\n  event_id {k} NOT NULL,\n  event_type {k} NOT NULL,\n  dedupe_key {k},\n  payload_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  CONSTRAINT uk_se_thread_seq UNIQUE (workspace_id, session_id, thread_id, thread_seq),\n  CONSTRAINT uk_se_event_id UNIQUE (workspace_id, session_id, event_id),\n  CONSTRAINT uk_se_dedupe_key UNIQUE (workspace_id, session_id, thread_id, dedupe_key)\n){s}"
    ));
    // 3. session_threads (zero-JSON fixed-width scalar watermark index, 100% rebuildable)
    #[cfg(feature = "ddl-mysql")]
    if dialect == SqlDialect::Mysql {
        stmts.push(format!(
            "CREATE TABLE IF NOT EXISTS session_threads (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  applied_seq BIGINT NOT NULL DEFAULT 0,\n  base_seq BIGINT NOT NULL DEFAULT 0,\n  settled_seq BIGINT NOT NULL DEFAULT 0,\n  calls_settled_seq BIGINT NOT NULL DEFAULT 0,\n  last_input_seq BIGINT NOT NULL DEFAULT 0,\n  consumed_input_seq BIGINT NOT NULL DEFAULT 0,\n  outcome_seq BIGINT NOT NULL DEFAULT 0,\n  outcome_iteration BIGINT NOT NULL DEFAULT 0,\n  interrupt_seq BIGINT NOT NULL DEFAULT 0,\n  active_turn_id {k},\n  phase {k} NOT NULL,\n  ready_kind {k} NOT NULL,\n  wake_at_ms BIGINT,\n  open_calls_count BIGINT NOT NULL DEFAULT 0,\n  archived_seq BIGINT NOT NULL DEFAULT 0,\n  archive_manifest_key {k},\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, session_id, thread_id),\n  INDEX idx_st_ready_wake (ready_kind, wake_at_ms),\n  INDEX idx_st_phase_updated (phase, updated_at_ms)\n){s}"
        ));
    }
    if dialect != SqlDialect::Mysql {
        stmts.push(format!(
            "CREATE TABLE IF NOT EXISTS session_threads (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  applied_seq BIGINT NOT NULL DEFAULT 0,\n  base_seq BIGINT NOT NULL DEFAULT 0,\n  settled_seq BIGINT NOT NULL DEFAULT 0,\n  calls_settled_seq BIGINT NOT NULL DEFAULT 0,\n  last_input_seq BIGINT NOT NULL DEFAULT 0,\n  consumed_input_seq BIGINT NOT NULL DEFAULT 0,\n  outcome_seq BIGINT NOT NULL DEFAULT 0,\n  outcome_iteration BIGINT NOT NULL DEFAULT 0,\n  interrupt_seq BIGINT NOT NULL DEFAULT 0,\n  active_turn_id {k},\n  phase {k} NOT NULL,\n  ready_kind {k} NOT NULL,\n  wake_at_ms BIGINT,\n  open_calls_count BIGINT NOT NULL DEFAULT 0,\n  archived_seq BIGINT NOT NULL DEFAULT 0,\n  archive_manifest_key {k},\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, session_id, thread_id)\n){s}"
        ));
        stmts.push("CREATE INDEX IF NOT EXISTS idx_st_ready_wake ON session_threads (ready_kind, wake_at_ms);".to_string());
        stmts.push("CREATE INDEX IF NOT EXISTS idx_st_phase_updated ON session_threads (phase, updated_at_ms);".to_string());
    }
    stmts.extend([
        // 4. session_thread_leases (1:1 monotonic epoch fence isolated from projection rebuilds)
        format!(
            "CREATE TABLE IF NOT EXISTS session_thread_leases (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  epoch BIGINT NOT NULL DEFAULT 0,\n  owner_id {k},\n  lease_expires_at_ms BIGINT NOT NULL DEFAULT 0,\n  last_heartbeat_ms BIGINT NOT NULL DEFAULT 0,\n  UNIQUE (workspace_id, session_id, thread_id)\n){s}"
        ),
        // 5-6. agents & agent_versions
        format!(
            "CREATE TABLE IF NOT EXISTS agents (\n  {pk},\n  workspace_id {k} NOT NULL,\n  agent_id {k} NOT NULL,\n  name {k} NOT NULL,\n  latest_version BIGINT NOT NULL,\n  archived_at_ms BIGINT,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, agent_id)\n){s}"
        ),
        format!(
            "CREATE TABLE IF NOT EXISTS agent_versions (\n  {pk},\n  workspace_id {k} NOT NULL,\n  agent_id {k} NOT NULL,\n  version BIGINT NOT NULL,\n  provider {k} NOT NULL,\n  model {k} NOT NULL,\n  harness {k} NOT NULL,\n  spec_json {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, agent_id, version)\n){s}"
        ),
        // 7-8. vaults & credentials
        format!(
            "CREATE TABLE IF NOT EXISTS vaults (\n  {pk},\n  workspace_id {k} NOT NULL,\n  vault_id {k} NOT NULL,\n  name {k} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, vault_id)\n){s}"
        ),
        format!(
            "CREATE TABLE IF NOT EXISTS credentials (\n  {pk},\n  workspace_id {k} NOT NULL,\n  vault_id {k} NOT NULL,\n  credential_id {k} NOT NULL,\n  kind {k} NOT NULL,\n  display_name {k} NOT NULL,\n  ciphertext {t} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, vault_id, credential_id)\n){s}"
        ),
        // 9-10. skills & skill_versions
        format!(
            "CREATE TABLE IF NOT EXISTS skills (\n  {pk},\n  workspace_id {k} NOT NULL,\n  skill_id {k} NOT NULL,\n  name {k} NOT NULL,\n  latest_version BIGINT NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, skill_id)\n){s}"
        ),
        format!(
            "CREATE TABLE IF NOT EXISTS skill_versions (\n  {pk},\n  workspace_id {k} NOT NULL,\n  skill_id {k} NOT NULL,\n  version BIGINT NOT NULL,\n  blob_key {k} NOT NULL,\n  sha256 {k} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, skill_id, version)\n){s}"
        ),
        // 11. files
        format!(
            "CREATE TABLE IF NOT EXISTS files (\n  {pk},\n  workspace_id {k} NOT NULL,\n  file_id {k} NOT NULL,\n  filename {k} NOT NULL,\n  mime_type {k} NOT NULL,\n  size_bytes BIGINT NOT NULL,\n  blob_key {k} NOT NULL,\n  sha256 {k} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, file_id)\n){s}"
        ),
        // 12-14. memory_stores, memories, memory_versions (strong-consistent audit)
        format!(
            "CREATE TABLE IF NOT EXISTS memory_stores (\n  {pk},\n  workspace_id {k} NOT NULL,\n  store_id {k} NOT NULL,\n  name {k} NOT NULL,\n  description {t},\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, store_id)\n){s}"
        ),
        format!(
            "CREATE TABLE IF NOT EXISTS memories (\n  {pk},\n  workspace_id {k} NOT NULL,\n  store_id {k} NOT NULL,\n  memory_id {k} NOT NULL,\n  path {k} NOT NULL,\n  content_sha256 {k} NOT NULL,\n  size_bytes BIGINT NOT NULL,\n  version BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, store_id, memory_id),\n  UNIQUE (workspace_id, store_id, path)\n){s}"
        ),
        format!(
            "CREATE TABLE IF NOT EXISTS memory_versions (\n  {pk},\n  workspace_id {k} NOT NULL,\n  store_id {k} NOT NULL,\n  memory_id {k} NOT NULL,\n  version_id {k} NOT NULL,\n  version BIGINT NOT NULL,\n  content_sha256 {k},\n  inline_content {t},\n  redacted_at_ms BIGINT,\n  created_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, store_id, version_id)\n){s}"
        ),
        // 15. bonds (generic outer Bond registry)
        format!(
            "CREATE TABLE IF NOT EXISTS bonds (\n  {pk},\n  workspace_id {k} NOT NULL,\n  bond_id {k} NOT NULL,\n  kind {k} NOT NULL,\n  endpoint {k} NOT NULL,\n  config_json {t} NOT NULL,\n  status {k} NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, bond_id)\n){s}"
        ),
        // 16. usage_events (immutable token & picodollar metering ledger)
        #[cfg(feature = "ddl-mysql")]
        if dialect == SqlDialect::Mysql {
            format!(
                "CREATE TABLE IF NOT EXISTS usage_events (\n  {pk},\n  workspace_id {k} NOT NULL,\n  usage_event_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  provider {k} NOT NULL,\n  model {k} NOT NULL,\n  input_tokens BIGINT NOT NULL,\n  output_tokens BIGINT NOT NULL,\n  cost_picodollars BIGINT NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, usage_event_id),\n  INDEX idx_ue_ws_session_time (workspace_id, session_id, created_at_ms, usage_event_id),\n  INDEX idx_ue_ws_time (workspace_id, created_at_ms, usage_event_id)\n){s}"
            )
        } else {
            format!(
                "CREATE TABLE IF NOT EXISTS usage_events (\n  {pk},\n  workspace_id {k} NOT NULL,\n  usage_event_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  provider {k} NOT NULL,\n  model {k} NOT NULL,\n  input_tokens BIGINT NOT NULL,\n  output_tokens BIGINT NOT NULL,\n  cost_picodollars BIGINT NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, usage_event_id)\n){s}"
            )
        },
        #[cfg(not(feature = "ddl-mysql"))]
        format!(
            "CREATE TABLE IF NOT EXISTS usage_events (\n  {pk},\n  workspace_id {k} NOT NULL,\n  usage_event_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  provider {k} NOT NULL,\n  model {k} NOT NULL,\n  input_tokens BIGINT NOT NULL,\n  output_tokens BIGINT NOT NULL,\n  cost_picodollars BIGINT NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, usage_event_id)\n){s}"
        ),
        // Optional infra 17-18: kv_entries (TTL-only) & leader_leases
        format!(
            "CREATE TABLE IF NOT EXISTS kv_entries (\n  {pk},\n  namespace {k} NOT NULL,\n  entry_key {k} NOT NULL,\n  value_json {t} NOT NULL,\n  expires_at_ms BIGINT NOT NULL,\n  UNIQUE (namespace, entry_key)\n){s}"
        ),
        format!(
            "CREATE TABLE IF NOT EXISTS leader_leases (\n  {pk},\n  lease_key {k} NOT NULL,\n  owner_id {k} NOT NULL,\n  epoch BIGINT NOT NULL DEFAULT 0,\n  expires_at_ms BIGINT NOT NULL,\n  UNIQUE (lease_key)\n){s}"
        ),
    ]);
    if dialect != SqlDialect::Mysql {
        stmts.push("CREATE INDEX IF NOT EXISTS idx_ue_ws_session_time ON usage_events (workspace_id, session_id, created_at_ms, usage_event_id);".to_string());
        stmts.push("CREATE INDEX IF NOT EXISTS idx_ue_ws_time ON usage_events (workspace_id, created_at_ms, usage_event_id);".to_string());
    }
    stmts
}
