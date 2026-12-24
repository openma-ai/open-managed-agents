-- Open Managed Agents v2 — Outer MCP Bond Private D1 Tables (strictly outside 16+2 Pure Kernel)
-- Matches `bonds/mcp/src/contract.rs::render_mcp_bond_ddl(SqlDialect::D1)` byte-for-byte.
-- Zero foreign keys, zero native JSON columns, physical `pk` never used in domain cursors.

CREATE TABLE IF NOT EXISTS thread_mcp_states (
  pk INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  server_name TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_seq BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  schema_sha256 TEXT,
  frozen_schema_sha256 TEXT,
  window_generation BIGINT NOT NULL DEFAULT 1,
  cooldown_until_ms BIGINT,
  needs_reprobe INTEGER NOT NULL DEFAULT 0,
  transport_json TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, session_id, thread_id, server_name)
);
CREATE INDEX IF NOT EXISTS idx_tms_session_status ON thread_mcp_states (workspace_id, session_id, status, updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_tms_session_request ON thread_mcp_states (workspace_id, session_id, request_id);

CREATE TABLE IF NOT EXISTS mcp_tool_schemas (
  pk INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  schema_sha256 TEXT NOT NULL,
  tools_json TEXT NOT NULL,
  tool_count BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  last_used_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, schema_sha256)
);
CREATE INDEX IF NOT EXISTS idx_mts_ws_last_used ON mcp_tool_schemas (workspace_id, last_used_at_ms);

CREATE TABLE IF NOT EXISTS mcp_leases (
  pk INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  route TEXT NOT NULL,
  generation BIGINT NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  owner_id TEXT,
  expires_at_ms BIGINT NOT NULL DEFAULT 0,
  idle_expires_at_ms BIGINT NOT NULL DEFAULT 0,
  pending_at_ms BIGINT,
  pending_demand BIGINT NOT NULL DEFAULT 0,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, session_id, route)
);
CREATE INDEX IF NOT EXISTS idx_ml_route_pending ON mcp_leases (route, pending_at_ms, state, expires_at_ms, session_id);
CREATE INDEX IF NOT EXISTS idx_ml_state_expires ON mcp_leases (state, expires_at_ms, session_id);
