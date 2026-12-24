//! Cloudflare D1 `db.batch()` & SessionDO SQLite atomic batch builders for the 3 private
//! MCP Bond tables (`thread_mcp_states`, `mcp_tool_schemas`, `mcp_leases`).
//!
//! Shares exact lock-free CAS semantics with SQLite, PostgreSQL, and MySQL:
//! zero `FOR UPDATE`, zero foreign keys, zero `pk` domain leakage.

use openma_core::schema::SqlDialect;
use openma_storage::ThreadKey;
use openma_storage::d1::{D1Param, D1Statement};

use crate::contract::{
    DEFAULT_MCP_LEASE_IDLE_MS, DEFAULT_SCHEMA_TOUCH_THROTTLE_MS, McpDiscoveryState,
    render_mcp_bond_ddl,
};

fn status_str(st: McpDiscoveryState) -> &'static str {
    match st {
        McpDiscoveryState::Uninitialized => "uninitialized",
        McpDiscoveryState::Pending => "pending",
        McpDiscoveryState::Ready => "ready",
        McpDiscoveryState::AuthFailed => "auth_failed",
        McpDiscoveryState::ConnectionFailed => "connection_failed",
    }
}

fn upsert_lease_demand_stmt(
    workspace_id: &str,
    session_id: &str,
    route: &str,
    now_ms: i64,
) -> D1Statement {
    let idle_exp = now_ms + (DEFAULT_MCP_LEASE_IDLE_MS as i64);
    D1Statement {
        sql: "INSERT INTO mcp_leases \
              (workspace_id, session_id, route, generation, state, owner_id, expires_at_ms, idle_expires_at_ms, pending_at_ms, pending_demand, updated_at_ms) \
              VALUES (?, ?, ?, 0, 'queued', NULL, 0, ?, ?, 1, ?) \
              ON CONFLICT (workspace_id, session_id, route) DO UPDATE SET \
                pending_demand = pending_demand + 1, \
                pending_at_ms = COALESCE(pending_at_ms, excluded.pending_at_ms), \
                idle_expires_at_ms = excluded.idle_expires_at_ms, \
                updated_at_ms = excluded.updated_at_ms"
            .to_string(),
        params: vec![
            D1Param::Text(workspace_id.to_string()),
            D1Param::Text(session_id.to_string()),
            D1Param::Text(route.to_string()),
            D1Param::Int(idle_exp),
            D1Param::Int(now_ms),
            D1Param::Int(now_ms),
        ],
    }
}

/// Returns all DDL statements creating the 3 private MCP Bond tables & indexes on Cloudflare D1.
pub fn build_mcp_d1_ddl_statements() -> Vec<D1Statement> {
    render_mcp_bond_ddl(SqlDialect::D1)
        .into_iter()
        .map(|sql| D1Statement {
            sql,
            params: Vec::new(),
        })
        .collect()
}

/// Atomically registers/re-arms a thread MCP server as `pending` AND increments `mcp_leases.pending_demand`.
pub fn build_register_server_pending_d1_batch(
    key: &ThreadKey,
    route: &str,
    server_name: &str,
    transport_json: &serde_json::Value,
    now_ms: i64,
) -> Vec<D1Statement> {
    let req_id = format!("mcpreq_{server_name}_{now_ms}");
    vec![
        D1Statement {
            sql: "INSERT INTO thread_mcp_states \
                  (workspace_id, session_id, thread_id, server_name, request_id, request_seq, status, \
                   schema_sha256, frozen_schema_sha256, window_generation, cooldown_until_ms, needs_reprobe, \
                   transport_json, error_code, error_message, updated_at_ms) \
                  VALUES (?, ?, ?, ?, ?, 1, 'pending', NULL, NULL, 1, NULL, 0, ?, NULL, NULL, ?) \
                  ON CONFLICT (workspace_id, session_id, thread_id, server_name) DO UPDATE SET \
                    request_id = excluded.request_id, \
                    request_seq = request_seq + 1, \
                    status = 'pending', \
                    cooldown_until_ms = NULL, \
                    needs_reprobe = 0, \
                    transport_json = excluded.transport_json, \
                    error_code = NULL, \
                    error_message = NULL, \
                    updated_at_ms = excluded.updated_at_ms"
                .to_string(),
            params: vec![
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Text(server_name.to_string()),
                D1Param::Text(req_id),
                D1Param::Text(transport_json.to_string()),
                D1Param::Int(now_ms),
            ],
        },
        upsert_lease_demand_stmt(&key.workspace_id, &key.session_id, route, now_ms),
    ]
}

/// Atomically bumps `mcp_leases.pending_demand` to wake MCP workers for queued `agent.mcp_tool_use` calls.
pub fn build_bump_call_demand_d1_batch(
    workspace_id: &str,
    session_id: &str,
    route: &str,
    now_ms: i64,
) -> Vec<D1Statement> {
    vec![upsert_lease_demand_stmt(workspace_id, session_id, route, now_ms)]
}

/// CAS acquisition of an MCP lease bumping monotonic `generation` (requires `rows_affected == 1`).
pub fn build_acquire_mcp_lease_d1_batch(
    workspace_id: &str,
    session_id: &str,
    route: &str,
    expected_generation: u64,
    owner_id: &str,
    now_ms: i64,
    ttl_ms: i64,
) -> Vec<D1Statement> {
    vec![D1Statement {
        sql: "UPDATE mcp_leases \
              SET generation = generation + 1, state = 'active', owner_id = ?, \
                  expires_at_ms = ?, idle_expires_at_ms = ?, updated_at_ms = ? \
              WHERE workspace_id = ? AND session_id = ? AND route = ? \
                AND generation = ? AND expires_at_ms <= ?"
            .to_string(),
        params: vec![
            D1Param::Text(owner_id.to_string()),
            D1Param::Int(now_ms + ttl_ms),
            D1Param::Int(now_ms + (DEFAULT_MCP_LEASE_IDLE_MS as i64)),
            D1Param::Int(now_ms),
            D1Param::Text(workspace_id.to_string()),
            D1Param::Text(session_id.to_string()),
            D1Param::Text(route.to_string()),
            D1Param::Int(expected_generation as i64),
            D1Param::Int(now_ms),
        ],
    }]
}

/// Releases an MCP lease while preserving `pending_at_ms` whenever new demand arrived mid-flight.
#[allow(clippy::too_many_arguments)]
pub fn build_release_mcp_lease_d1_batch(
    workspace_id: &str,
    session_id: &str,
    route: &str,
    generation: u64,
    owner_id: &str,
    handled_demand: u64,
    now_ms: i64,
) -> Vec<D1Statement> {
    vec![D1Statement {
        sql: "UPDATE mcp_leases \
              SET state = 'stopped', owner_id = NULL, expires_at_ms = ?, \
                  pending_at_ms = CASE WHEN pending_demand <= ? THEN NULL ELSE pending_at_ms END, \
                  updated_at_ms = ? \
              WHERE workspace_id = ? AND session_id = ? AND route = ? \
                AND generation = ? AND owner_id = ?"
            .to_string(),
        params: vec![
            D1Param::Int(now_ms),
            D1Param::Int(handled_demand as i64),
            D1Param::Int(now_ms),
            D1Param::Text(workspace_id.to_string()),
            D1Param::Text(session_id.to_string()),
            D1Param::Text(route.to_string()),
            D1Param::Int(generation as i64),
            D1Param::Text(owner_id.to_string()),
        ],
    }]
}

/// Atomically upserts content-addressed `mcp_tool_schemas` (with 24h touch throttle) AND
/// CAS-completes `thread_mcp_states` (`status='pending' AND request_seq=?`), preserving
/// any existing `frozen_schema_sha256` within the current Compaction window!
#[allow(clippy::too_many_arguments)]
pub fn build_complete_discovery_ready_d1_batch(
    key: &ThreadKey,
    server_name: &str,
    expected_request_seq: u64,
    schema_sha256: &str,
    tools_json: &str,
    tool_count: u64,
    now_ms: i64,
) -> Vec<D1Statement> {
    let throttle_cutoff = now_ms - (DEFAULT_SCHEMA_TOUCH_THROTTLE_MS as i64);
    vec![
        D1Statement {
            sql: "INSERT INTO mcp_tool_schemas \
                  (workspace_id, schema_sha256, tools_json, tool_count, created_at_ms, last_used_at_ms) \
                  VALUES (?, ?, ?, ?, ?, ?) \
                  ON CONFLICT (workspace_id, schema_sha256) DO UPDATE SET \
                    last_used_at_ms = CASE WHEN last_used_at_ms < ? THEN excluded.last_used_at_ms ELSE last_used_at_ms END"
                .to_string(),
            params: vec![
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(schema_sha256.to_string()),
                D1Param::Text(tools_json.to_string()),
                D1Param::Int(tool_count as i64),
                D1Param::Int(now_ms),
                D1Param::Int(now_ms),
                D1Param::Int(throttle_cutoff),
            ],
        },
        D1Statement {
            sql: "UPDATE thread_mcp_states \
                  SET status = 'ready', \
                      schema_sha256 = ?, \
                      frozen_schema_sha256 = COALESCE(frozen_schema_sha256, ?), \
                      cooldown_until_ms = NULL, \
                      needs_reprobe = 0, \
                      error_code = NULL, \
                      error_message = NULL, \
                      updated_at_ms = ? \
                  WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ? \
                    AND status = 'pending' AND request_seq = ?"
                .to_string(),
            params: vec![
                D1Param::Text(schema_sha256.to_string()),
                D1Param::Text(schema_sha256.to_string()),
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Text(server_name.to_string()),
                D1Param::Int(expected_request_seq as i64),
            ],
        },
    ]
}

/// CAS-records a discovery failure (`auth_failed` with zero cooldown OR `connection_failed`
/// with cooldown), strictly preserving `frozen_schema_sha256` for Prompt Cache.
#[allow(clippy::too_many_arguments)]
pub fn build_fail_discovery_d1_batch(
    key: &ThreadKey,
    server_name: &str,
    expected_request_seq: u64,
    is_auth_error: bool,
    cooldown_until_ms: Option<i64>,
    error_code: &str,
    error_message: &str,
    now_ms: i64,
) -> Vec<D1Statement> {
    let st = if is_auth_error {
        status_str(McpDiscoveryState::AuthFailed)
    } else {
        status_str(McpDiscoveryState::ConnectionFailed)
    };
    let effective_cooldown = if is_auth_error {
        None
    } else {
        cooldown_until_ms
    };
    vec![D1Statement {
        sql: "UPDATE thread_mcp_states \
              SET status = ?, \
                  cooldown_until_ms = ?, \
                  needs_reprobe = 1, \
                  error_code = ?, \
                  error_message = ?, \
                  updated_at_ms = ? \
              WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ? \
                AND status = 'pending' AND request_seq = ?"
            .to_string(),
        params: vec![
            D1Param::Text(st.to_string()),
            effective_cooldown.map_or(D1Param::Null, D1Param::Int),
            D1Param::Text(error_code.to_string()),
            D1Param::Text(error_message.to_string()),
            D1Param::Int(now_ms),
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Text(key.thread_id.clone()),
            D1Param::Text(server_name.to_string()),
            D1Param::Int(expected_request_seq as i64),
        ],
    }]
}

/// Atomically bumps `window_generation`, clears `frozen_schema_sha256`, and wakes MCP workers.
pub fn build_advance_compaction_window_d1_batch(
    key: &ThreadKey,
    route: &str,
    now_ms: i64,
) -> Vec<D1Statement> {
    vec![
        D1Statement {
            sql: "UPDATE thread_mcp_states \
                  SET request_id = 'compact_' || CAST(window_generation + 1 AS TEXT), \
                      window_generation = window_generation + 1, \
                      frozen_schema_sha256 = NULL, \
                      request_seq = request_seq + 1, \
                      status = 'pending', \
                      cooldown_until_ms = NULL, \
                      needs_reprobe = 0, \
                      updated_at_ms = ? \
                  WHERE workspace_id = ? AND session_id = ? AND thread_id = ?"
                .to_string(),
            params: vec![
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
            ],
        },
        upsert_lease_demand_stmt(&key.workspace_id, &key.session_id, route, now_ms),
    ]
}

/// Atomically clears `schema_sha256` & `frozen_schema_sha256` on Vault credential rotation
/// and supersedes any in-flight warmup via `request_seq = request_seq + 1`.
pub fn build_invalidate_credentials_d1_batch(
    workspace_id: &str,
    session_id: &str,
    route: &str,
    server_name: &str,
    now_ms: i64,
) -> Vec<D1Statement> {
    let req_id = format!("vault_inv_{server_name}_{now_ms}");
    vec![
        D1Statement {
            sql: "UPDATE thread_mcp_states \
                  SET schema_sha256 = NULL, \
                      frozen_schema_sha256 = NULL, \
                      request_id = ?, \
                      request_seq = request_seq + 1, \
                      status = 'pending', \
                      cooldown_until_ms = NULL, \
                      needs_reprobe = 0, \
                      error_code = NULL, \
                      error_message = NULL, \
                      updated_at_ms = ? \
                  WHERE workspace_id = ? AND session_id = ? AND server_name = ?"
                .to_string(),
            params: vec![
                D1Param::Text(req_id),
                D1Param::Int(now_ms),
                D1Param::Text(workspace_id.to_string()),
                D1Param::Text(session_id.to_string()),
                D1Param::Text(server_name.to_string()),
            ],
        },
        upsert_lease_demand_stmt(workspace_id, session_id, route, now_ms),
    ]
}
