//! Open Managed Agents v2 — Outer MCP Bond Pure Sans-I/O Contract, Prompt Cache Prefix Freeze,
//! and 4-Dialect Private DDL (unifying ADR 0075 & ADR 0091).
//!
//! Architectural guarantees:
//! 1. Lives strictly outside the 16+2 Pure Kernel schema (`render_v2_kernel_ddl`).
//! 2. Zero `FOREIGN KEY` / `REFERENCES`, zero native `JSON` columns, `BIGINT` ms timestamps,
//!    physical surrogate `pk` never leaked into secondary indexes or domain cursors.
//! 3. Compaction-window Prompt Cache prefix freeze: within a `window_generation`, transient
//!    connection failures preserve `frozen_schema_sha256` and append a tail availability notice
//!    instead of mutating `tools[]`, while `tool_search` deferred activations append monotonically.
//! 4. Readonly `tools/list` retries transiently (3-attempt split budget); mutating `tools/call`
//!    strictly never replays on `Ambiguous` and fast-fails `401/403`/SSRF with zero cooldown.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use openma_core::pomdp::ToolHintProfile;
use openma_core::schema::SqlDialect;

pub const MCP_BOND_CORE_TABLES: [&str; 3] = [
    "thread_mcp_states",
    "mcp_tool_schemas",
    "mcp_leases",
];

pub const MCP_BOND_EXTENSION_TABLES: [&str; 4] = [
    "session_mcp_tokens",
    "mcp_event_subscriptions",
    "hosted_mcp_subscriptions",
    "hosted_mcp_tasks",
];

pub const DEFAULT_WARMUP_GRACE_WINDOW_MS: u64 = 3_000;
pub const DEFAULT_CONNECTION_COOLDOWN_MS: u64 = 30_000;
pub const DEFAULT_MCP_LEASE_IDLE_MS: u64 = 300_000;
pub const DEFAULT_SCHEMA_TOUCH_THROTTLE_MS: u64 = 86_400_000;

/// MCP Bond routing plane (`sessions.mcp_routing_json` / Bond config).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpRouteKind {
    CloudPool,
    SessionEnvironment,
    TenantSelfHosted,
    InternalSource,
}

/// Thread-level MCP server discovery status stored in `thread_mcp_states`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpDiscoveryState {
    Uninitialized,
    Pending,
    Ready,
    AuthFailed,
    ConnectionFailed,
}

/// Pure Compaction-window Prompt Cache prefix controller for one `(thread_id, server_name)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpPrefixWindow {
    pub server_name: String,
    pub status: McpDiscoveryState,
    pub window_generation: u64,
    pub request_seq: u64,
    pub schema_sha256: Option<String>,
    pub frozen_schema_sha256: Option<String>,
    pub cooldown_until_ms: Option<u64>,
    pub needs_reprobe: bool,
    pub availability_notice: Option<String>,
    /// Monotonically appended deferred tools unlocked via `tool_search` within `window_generation`.
    pub activated_tools: Vec<String>,
}

impl McpPrefixWindow {
    pub fn new(server_name: impl Into<String>) -> Self {
        Self {
            server_name: server_name.into(),
            status: McpDiscoveryState::Uninitialized,
            window_generation: 1,
            request_seq: 0,
            schema_sha256: None,
            frozen_schema_sha256: None,
            cooldown_until_ms: None,
            needs_reprobe: false,
            availability_notice: None,
            activated_tools: Vec::new(),
        }
    }

    /// Session creation non-blocking warmup registration (`Uninitialized -> Pending`).
    pub fn enqueue_warmup(&mut self) -> u64 {
        self.request_seq = self.request_seq.saturating_add(1);
        self.status = McpDiscoveryState::Pending;
        self.cooldown_until_ms = None;
        self.needs_reprobe = false;
        self.request_seq
    }

    /// CAS-guarded application of a successful `tools/list` response.
    /// Rejects stale in-flight warmups whose `request_seq` was superseded by Vault invalidation or Compaction.
    pub fn apply_discovery_ready(&mut self, request_seq: u64, schema_sha256: impl Into<String>) -> bool {
        if request_seq != self.request_seq {
            return false;
        }
        let sha = schema_sha256.into();
        self.schema_sha256 = Some(sha.clone());
        // Freeze the first resolved schema within the current Compaction window so Prompt Cache stays intact.
        if self.frozen_schema_sha256.is_none() {
            self.frozen_schema_sha256 = Some(sha);
        }
        self.status = McpDiscoveryState::Ready;
        self.cooldown_until_ms = None;
        self.needs_reprobe = false;
        self.availability_notice = None;
        true
    }

    /// Records a transient network/timeout `tools/list` failure after split-budget retries:
    /// sets 30s cooldown, preserves `frozen_schema_sha256`, and emits a tail availability notice.
    pub fn apply_connection_failed(
        &mut self,
        request_seq: u64,
        now_ms: u64,
        reason: impl Into<String>,
    ) -> bool {
        if request_seq != self.request_seq {
            return false;
        }
        self.status = McpDiscoveryState::ConnectionFailed;
        self.cooldown_until_ms = Some(now_ms.saturating_add(DEFAULT_CONNECTION_COOLDOWN_MS));
        self.needs_reprobe = true;
        self.availability_notice = Some(format!(
            "[mcp:{} temporarily unreachable: {}; frozen tool declarations preserved for prompt cache]",
            self.server_name,
            reason.into()
        ));
        true
    }

    /// Records a `401/403` auth failure: fast-fails with ZERO network cooldown so credential repair takes effect immediately.
    pub fn apply_auth_failed(&mut self, request_seq: u64, reason: impl Into<String>) -> bool {
        if request_seq != self.request_seq {
            return false;
        }
        self.status = McpDiscoveryState::AuthFailed;
        self.cooldown_until_ms = None;
        self.needs_reprobe = true;
        self.availability_notice = Some(format!(
            "[mcp:{} authentication failed: {}; refresh vault credentials to re-enable]",
            self.server_name,
            reason.into()
        ));
        true
    }

    /// Marks the server for reprobe after a `tools/call` connection or auth failure without breaking `frozen_schema_sha256`.
    pub fn mark_needs_reprobe_from_call_error(&mut self, reason: impl Into<String>) {
        self.needs_reprobe = true;
        self.availability_notice = Some(format!(
            "[mcp:{} call degraded: {}; will reprobe on next turn]",
            self.server_name,
            reason.into()
        ));
    }

    /// Monotonically appends a deferred tool unlocked via `tool_search` inside the current window.
    /// Existing tools are never deleted or reordered, preserving prefix Prompt Cache hits.
    pub fn activate_tool_via_search(&mut self, tool_name: impl Into<String>) -> bool {
        let name = tool_name.into();
        if self.activated_tools.iter().any(|existing| existing == &name) {
            return false;
        }
        self.activated_tools.push(name);
        true
    }

    /// Compaction advances `base_seq`: bumps `window_generation`, unfreezes prefix, resets activated
    /// deferred tools, and schedules a fresh `tools/list` probe.
    pub fn advance_compaction_window(&mut self) -> u64 {
        self.window_generation = self.window_generation.saturating_add(1);
        self.request_seq = self.request_seq.saturating_add(1);
        self.frozen_schema_sha256 = None;
        self.activated_tools.clear();
        self.cooldown_until_ms = None;
        self.needs_reprobe = false;
        self.availability_notice = None;
        self.status = McpDiscoveryState::Pending;
        self.request_seq
    }

    /// Vault credential update or binding override invalidates frozen schemas and supersedes any in-flight warmup.
    pub fn invalidate_credentials(&mut self) -> u64 {
        self.request_seq = self.request_seq.saturating_add(1);
        self.schema_sha256 = None;
        self.frozen_schema_sha256 = None;
        self.cooldown_until_ms = None;
        self.needs_reprobe = false;
        self.availability_notice = None;
        self.status = McpDiscoveryState::Pending;
        self.request_seq
    }

    /// Fast-path decision for Runner pre-inference `RunMcpSchemas`:
    /// - `Ready && !needs_reprobe` -> 0ms zero-probe cache hit
    /// - `ConnectionFailed` within 30s cooldown -> skip redial and keep frozen prefix + tail notice
    /// - `AuthFailed` -> never cooled down (fast-fail / immediate retry once credentials change)
    pub fn should_skip_probe(&self, now_ms: u64) -> bool {
        match self.status {
            McpDiscoveryState::Ready => !self.needs_reprobe,
            McpDiscoveryState::ConnectionFailed => self
                .cooldown_until_ms
                .map(|until| now_ms < until)
                .unwrap_or(false),
            McpDiscoveryState::AuthFailed
            | McpDiscoveryState::Pending
            | McpDiscoveryState::Uninitialized => false,
        }
    }

    /// Effective schema SHA-256 presented to the LLM `tools[]` declaration (always prefers frozen prefix).
    pub fn effective_tools_schema_sha256(&self) -> Option<&str> {
        self.frozen_schema_sha256
            .as_deref()
            .or(self.schema_sha256.as_deref())
    }
}

/// Language-agnostic wire request sent to an isolated MCP Bond Worker (`mawt.mcp.*` scoped token).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum McpWorkerRequest {
    ToolsList {
        workspace_id: String,
        session_id: String,
        thread_id: String,
        server_name: String,
        request_seq: u64,
        lease_generation: u64,
        max_transient_retries: u8,
        timeout_ms: u64,
    },
    ToolsCall {
        workspace_id: String,
        session_id: String,
        thread_id: String,
        server_name: String,
        call_id: String,
        tool_name: String,
        lease_generation: u64,
        arguments: serde_json::Value,
        timeout_ms: u64,
    },
}

/// Language-agnostic wire response emitted by an isolated MCP Bond Worker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum McpWorkerResponse {
    ToolsListOk {
        schema_sha256: String,
        tool_count: u64,
        tools_json: String,
    },
    ToolsCallOk {
        call_id: String,
        output: serde_json::Value,
        metadata: BTreeMap<String, String>,
    },
    AuthFailed {
        code: String,
        message: String,
    },
    ConnectionFailed {
        code: String,
        message: String,
    },
    /// Strict non-replay outcome for mutating `tools/call` timeouts/network drops.
    Ambiguous {
        call_id: String,
        reason: String,
    },
}

/// Full tool definition stored inside content-addressed `mcp_tool_schemas.tools_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpToolDefinition {
    pub name: String,
    pub description: String,
    pub input_schema: serde_json::Value,
    #[serde(default)]
    pub read_only: bool,
    /// Standard MCP `ToolAnnotations` hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotations: Option<ToolHintProfile>,
}

impl McpToolDefinition {
    /// Returns the effective MCP hint profile, falling back to `read_only` when `annotations` is omitted.
    pub fn effective_annotations(&self) -> ToolHintProfile {
        let mut hints = self.annotations.clone().unwrap_or_default();
        if hints.read_only_hint.is_none() && self.read_only {
            hints.read_only_hint = Some(true);
        }
        hints
    }
}

/// Compact directory index entry injected into `Belief` (Progressive Disclosure: zero full JSON schema).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpCatalogSummaryEntry {
    pub server_name: String,
    pub tool_name: String,
    pub summary: String,
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotations: Option<ToolHintProfile>,
}

/// Persisted row model for `thread_mcp_states`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadMcpStateRecord {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub server_name: String,
    pub request_id: String,
    pub request_seq: u64,
    pub status: McpDiscoveryState,
    pub schema_sha256: Option<String>,
    pub frozen_schema_sha256: Option<String>,
    pub window_generation: u64,
    pub cooldown_until_ms: Option<i64>,
    pub needs_reprobe: bool,
    pub transport_json: serde_json::Value,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub updated_at_ms: i64,
}

impl ThreadMcpStateRecord {
    pub fn effective_schema_sha256(&self) -> Option<&str> {
        self.frozen_schema_sha256
            .as_deref()
            .or(self.schema_sha256.as_deref())
    }

    pub fn should_skip_probe(&self, now_ms: i64) -> bool {
        match self.status {
            McpDiscoveryState::Ready => !self.needs_reprobe,
            McpDiscoveryState::ConnectionFailed => self
                .cooldown_until_ms
                .map(|until| now_ms < until)
                .unwrap_or(false),
            McpDiscoveryState::AuthFailed
            | McpDiscoveryState::Pending
            | McpDiscoveryState::Uninitialized => false,
        }
    }
}

/// Persisted row model for `mcp_tool_schemas`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpToolSchemaRecord {
    pub workspace_id: String,
    pub schema_sha256: String,
    pub tools_json: String,
    pub tool_count: u64,
    pub created_at_ms: i64,
    pub last_used_at_ms: i64,
}

/// Persisted row model for `mcp_leases`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpLeaseRecord {
    pub workspace_id: String,
    pub session_id: String,
    pub route: String,
    pub generation: u64,
    pub state: String,
    pub owner_id: Option<String>,
    pub expires_at_ms: i64,
    pub idle_expires_at_ms: i64,
    pub pending_at_ms: Option<i64>,
    pub pending_demand: u64,
    pub updated_at_ms: i64,
}

/// Summary of mid-window capability drift between `frozen_schema_sha256` and live `schema_sha256`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpSchemaDriftSummary {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub modified: Vec<String>,
}

impl McpSchemaDriftSummary {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty() && self.modified.is_empty()
    }
}

/// Computes deterministic capability drift between the Compaction-frozen prior schema and
/// the latest observed live schema so EpisodeController can emit a tail POMDP drift signal without
/// mutating the frozen `tools[]` prefix.
pub fn diff_frozen_and_live_tools(
    frozen: &[McpToolDefinition],
    live: &[McpToolDefinition],
) -> McpSchemaDriftSummary {
    let mut frozen_map: BTreeMap<&str, &McpToolDefinition> = BTreeMap::new();
    for t in frozen {
        frozen_map.insert(t.name.as_str(), t);
    }
    let mut live_map: BTreeMap<&str, &McpToolDefinition> = BTreeMap::new();
    for t in live {
        live_map.insert(t.name.as_str(), t);
    }

    let mut summary = McpSchemaDriftSummary::default();
    for (name, live_def) in &live_map {
        match frozen_map.get(name) {
            None => summary.added.push((*name).to_string()),
            Some(frozen_def) if frozen_def != live_def => {
                summary.modified.push((*name).to_string());
            }
            Some(_) => {}
        }
    }
    for name in frozen_map.keys() {
        if !live_map.contains_key(name) {
            summary.removed.push((*name).to_string());
        }
    }
    summary
}

fn sanitize_untrusted_inline_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .map(|c| match c {
            '<' | '>' => ' ',
            c if c.is_control() => ' ',
            other => other,
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

/// Builds a compact untrusted-data-safe directory index from frozen MCP schemas
/// without leaking full JSON schemas or control/tag-spoofing characters into the LLM prompt.
pub fn build_compact_catalog_index(
    servers: &[(String, Vec<McpToolDefinition>)],
) -> Vec<McpCatalogSummaryEntry> {
    let mut out = Vec::new();
    for (server_name, tools) in servers {
        for tool in tools {
            let summary = sanitize_untrusted_inline_text(&tool.description, 120);
            let effective = tool.effective_annotations();
            out.push(McpCatalogSummaryEntry {
                server_name: sanitize_untrusted_inline_text(server_name, 64),
                tool_name: sanitize_untrusted_inline_text(&tool.name, 64),
                summary,
                read_only: effective.read_only_hint.unwrap_or(tool.read_only),
                annotations: Some(effective),
            });
        }
    }
    out.sort_by(|a, b| {
        a.server_name
            .cmp(&b.server_name)
            .then_with(|| a.tool_name.cmp(&b.tool_name))
    });
    out
}

/// Deterministic `tool_search` matcher over frozen thread MCP tool definitions.
/// Scores exact/prefix/substring matches on server name, tool name, and description,
/// returning at most `limit` full definitions sorted deterministically.
pub fn search_mcp_tools(
    servers: &[(String, Vec<McpToolDefinition>)],
    query: &str,
    limit: usize,
) -> Vec<(String, McpToolDefinition)> {
    let limit = limit.max(1);
    let q_lower = query.trim().to_ascii_lowercase();
    let tokens: Vec<&str> = q_lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .filter(|t| !t.is_empty())
        .collect();

    let mut scored: Vec<(u64, String, McpToolDefinition)> = Vec::new();
    for (server_name, tools) in servers {
        let server_l = server_name.to_ascii_lowercase();
        for tool in tools {
            let name_l = tool.name.to_ascii_lowercase();
            let desc_l = tool.description.to_ascii_lowercase();
            let mut score = 0u64;
            if tokens.is_empty() {
                score = 1;
            } else {
                if name_l == q_lower || format!("{server_l}::{name_l}") == q_lower {
                    score += 100;
                }
                for tok in &tokens {
                    if name_l == *tok {
                        score += 50;
                    } else if name_l.contains(tok) {
                        score += 20;
                    }
                    if server_l.contains(tok) {
                        score += 10;
                    }
                    if desc_l.contains(tok) {
                        score += 5;
                    }
                }
            }
            if score > 0 {
                scored.push((score, server_name.clone(), tool.clone()));
            }
        }
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.name.cmp(&b.2.name))
    });
    scored
        .into_iter()
        .take(limit)
        .map(|(_, srv, def)| (srv, def))
        .collect()
}

/// Renders the 3 core private MCP Bond DDL tables (`thread_mcp_states`, `mcp_tool_schemas`,
/// `mcp_leases`) across PostgreSQL, MySQL, SQLite, and Cloudflare D1.
/// Strictly kept outside `render_v2_kernel_ddl` (16+2 Pure Kernel).
pub fn render_mcp_bond_ddl(dialect: SqlDialect) -> Vec<String> {
    let pk = dialect.pk_col();
    let k = dialect.key_str();
    let t = dialect.text_col();
    let mt = dialect.medium_text_col();
    let s = dialect.table_suffix();

    if dialect == SqlDialect::Mysql {
        return vec![
            format!(
                "CREATE TABLE IF NOT EXISTS thread_mcp_states (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  server_name {k} NOT NULL,\n  request_id {k} NOT NULL,\n  request_seq BIGINT NOT NULL DEFAULT 0,\n  status {k} NOT NULL,\n  schema_sha256 {k},\n  frozen_schema_sha256 {k},\n  window_generation BIGINT NOT NULL DEFAULT 1,\n  cooldown_until_ms BIGINT,\n  needs_reprobe INTEGER NOT NULL DEFAULT 0,\n  transport_json {t} NOT NULL,\n  error_code {k},\n  error_message {t},\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, session_id, thread_id, server_name),\n  INDEX idx_tms_session_status (workspace_id, session_id, status, updated_at_ms),\n  INDEX idx_tms_session_request (workspace_id, session_id, request_id)\n){s}"
            ),
            format!(
                "CREATE TABLE IF NOT EXISTS mcp_tool_schemas (\n  {pk},\n  workspace_id {k} NOT NULL,\n  schema_sha256 {k} NOT NULL,\n  tools_json {mt} NOT NULL,\n  tool_count BIGINT NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  last_used_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, schema_sha256),\n  INDEX idx_mts_ws_last_used (workspace_id, last_used_at_ms)\n){s}"
            ),
            format!(
                "CREATE TABLE IF NOT EXISTS mcp_leases (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  route {k} NOT NULL,\n  generation BIGINT NOT NULL DEFAULT 0,\n  state {k} NOT NULL,\n  owner_id {k},\n  expires_at_ms BIGINT NOT NULL DEFAULT 0,\n  idle_expires_at_ms BIGINT NOT NULL DEFAULT 0,\n  pending_at_ms BIGINT,\n  pending_demand BIGINT NOT NULL DEFAULT 0,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, session_id, route),\n  INDEX idx_ml_route_pending (route, pending_at_ms, state, expires_at_ms, session_id),\n  INDEX idx_ml_state_expires (state, expires_at_ms, session_id)\n){s}"
            ),
        ];
    }

    vec![
        // 1. thread_mcp_states: lean thread-level discovery pointer + Compaction prefix freeze
        format!(
            "CREATE TABLE IF NOT EXISTS thread_mcp_states (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  thread_id {k} NOT NULL,\n  server_name {k} NOT NULL,\n  request_id {k} NOT NULL,\n  request_seq BIGINT NOT NULL DEFAULT 0,\n  status {k} NOT NULL,\n  schema_sha256 {k},\n  frozen_schema_sha256 {k},\n  window_generation BIGINT NOT NULL DEFAULT 1,\n  cooldown_until_ms BIGINT,\n  needs_reprobe INTEGER NOT NULL DEFAULT 0,\n  transport_json {t} NOT NULL,\n  error_code {k},\n  error_message {t},\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, session_id, thread_id, server_name)\n){s}"
        ),
        "CREATE INDEX IF NOT EXISTS idx_tms_session_status ON thread_mcp_states (workspace_id, session_id, status, updated_at_ms);".to_string(),
        "CREATE INDEX IF NOT EXISTS idx_tms_session_request ON thread_mcp_states (workspace_id, session_id, request_id);".to_string(),
        // 2. mcp_tool_schemas: tenant-level content-addressed deduplicated schema store
        format!(
            "CREATE TABLE IF NOT EXISTS mcp_tool_schemas (\n  {pk},\n  workspace_id {k} NOT NULL,\n  schema_sha256 {k} NOT NULL,\n  tools_json {mt} NOT NULL,\n  tool_count BIGINT NOT NULL,\n  created_at_ms BIGINT NOT NULL,\n  last_used_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, schema_sha256)\n){s}"
        ),
        "CREATE INDEX IF NOT EXISTS idx_mts_ws_last_used ON mcp_tool_schemas (workspace_id, last_used_at_ms);".to_string(),
        // 3. mcp_leases: independent MCP worker lease & monotonic pending_demand queue
        format!(
            "CREATE TABLE IF NOT EXISTS mcp_leases (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  route {k} NOT NULL,\n  generation BIGINT NOT NULL DEFAULT 0,\n  state {k} NOT NULL,\n  owner_id {k},\n  expires_at_ms BIGINT NOT NULL DEFAULT 0,\n  idle_expires_at_ms BIGINT NOT NULL DEFAULT 0,\n  pending_at_ms BIGINT,\n  pending_demand BIGINT NOT NULL DEFAULT 0,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, session_id, route)\n){s}"
        ),
        "CREATE INDEX IF NOT EXISTS idx_ml_route_pending ON mcp_leases (route, pending_at_ms, state, expires_at_ms, session_id);".to_string(),
        "CREATE INDEX IF NOT EXISTS idx_ml_state_expires ON mcp_leases (state, expires_at_ms, session_id);".to_string(),
    ]
}
