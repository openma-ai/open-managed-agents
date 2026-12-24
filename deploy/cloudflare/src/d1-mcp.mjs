/**
 * Outer MCP Bond Cloudflare D1 (`env.DB.batch()`) atomic CAS primitives,
 * matching `bonds/mcp/src/d1.rs` and `bonds/mcp/src/store.rs` across all 4 SQL dialects.
 *
 * Iron rules:
 *  - Strictly outside the 16+2 Pure Kernel tables (`0002_mcp_bond.sql`).
 *  - Zero `FOR UPDATE`, zero foreign keys, physical `pk` never used in queries/ordering.
 */

const DEFAULT_MCP_LEASE_IDLE_MS = 300_000;
const DEFAULT_SCHEMA_TOUCH_THROTTLE_MS = 86_400_000;

export const SQL_UPSERT_MCP_LEASE_DEMAND =
  "INSERT INTO mcp_leases (workspace_id, session_id, route, generation, state, owner_id, expires_at_ms, idle_expires_at_ms, pending_at_ms, pending_demand, updated_at_ms) VALUES (?, ?, ?, 0, 'queued', NULL, 0, ?, ?, 1, ?) ON CONFLICT (workspace_id, session_id, route) DO UPDATE SET pending_demand = pending_demand + 1, pending_at_ms = COALESCE(pending_at_ms, excluded.pending_at_ms), idle_expires_at_ms = excluded.idle_expires_at_ms, updated_at_ms = excluded.updated_at_ms";

export const SQL_UPSERT_THREAD_MCP_PENDING =
  "INSERT INTO thread_mcp_states (workspace_id, session_id, thread_id, server_name, request_id, request_seq, status, schema_sha256, frozen_schema_sha256, window_generation, cooldown_until_ms, needs_reprobe, transport_json, error_code, error_message, updated_at_ms) VALUES (?, ?, ?, ?, ?, 1, 'pending', NULL, NULL, 1, NULL, 0, ?, NULL, NULL, ?) ON CONFLICT (workspace_id, session_id, thread_id, server_name) DO UPDATE SET request_id = excluded.request_id, request_seq = request_seq + 1, status = 'pending', cooldown_until_ms = NULL, needs_reprobe = 0, transport_json = excluded.transport_json, error_code = NULL, error_message = NULL, updated_at_ms = excluded.updated_at_ms";

export const SQL_ACQUIRE_MCP_LEASE =
  "UPDATE mcp_leases SET generation = generation + 1, state = 'active', owner_id = ?, expires_at_ms = ?, idle_expires_at_ms = ?, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND route = ? AND generation = ? AND expires_at_ms <= ?";

export const SQL_RELEASE_MCP_LEASE =
  "UPDATE mcp_leases SET state = 'stopped', owner_id = NULL, expires_at_ms = ?, pending_at_ms = CASE WHEN pending_demand <= ? THEN NULL ELSE pending_at_ms END, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND route = ? AND generation = ? AND owner_id = ?";

export const SQL_UPSERT_MCP_TOOL_SCHEMA =
  "INSERT INTO mcp_tool_schemas (workspace_id, schema_sha256, tools_json, tool_count, created_at_ms, last_used_at_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, schema_sha256) DO UPDATE SET last_used_at_ms = CASE WHEN last_used_at_ms < ? THEN excluded.last_used_at_ms ELSE last_used_at_ms END";

export const SQL_CAS_COMPLETE_DISCOVERY_READY =
  "UPDATE thread_mcp_states SET status = 'ready', schema_sha256 = ?, frozen_schema_sha256 = COALESCE(frozen_schema_sha256, ?), cooldown_until_ms = NULL, needs_reprobe = 0, error_code = NULL, error_message = NULL, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ? AND status = 'pending' AND request_seq = ?";

export const SQL_CAS_FAIL_DISCOVERY =
  "UPDATE thread_mcp_states SET status = ?, cooldown_until_ms = ?, needs_reprobe = 1, error_code = ?, error_message = ?, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ? AND status = 'pending' AND request_seq = ?";

export const SQL_ADVANCE_COMPACTION_WINDOW =
  "UPDATE thread_mcp_states SET request_id = 'compact_' || CAST(window_generation + 1 AS TEXT), window_generation = window_generation + 1, frozen_schema_sha256 = NULL, request_seq = request_seq + 1, status = 'pending', cooldown_until_ms = NULL, needs_reprobe = 0, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ?";

export const SQL_INVALIDATE_CREDENTIALS =
  "UPDATE thread_mcp_states SET schema_sha256 = NULL, frozen_schema_sha256 = NULL, request_id = ?, request_seq = request_seq + 1, status = 'pending', cooldown_until_ms = NULL, needs_reprobe = 0, error_code = NULL, error_message = NULL, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND server_name = ?";

export async function registerServerPendingD1(
  db,
  { workspaceId, sessionId, threadId },
  route,
  serverName,
  transportObj,
  nowMs,
) {
  const reqId = `mcpreq_${serverName}_${nowMs}`;
  const idleExp = nowMs + DEFAULT_MCP_LEASE_IDLE_MS;
  await db.batch([
    db
      .prepare(SQL_UPSERT_THREAD_MCP_PENDING)
      .bind(
        workspaceId,
        sessionId,
        threadId,
        serverName,
        reqId,
        JSON.stringify(transportObj ?? {}),
        nowMs,
      ),
    db
      .prepare(SQL_UPSERT_MCP_LEASE_DEMAND)
      .bind(workspaceId, sessionId, route, idleExp, nowMs, nowMs),
  ]);
}

export async function completeDiscoveryReadyD1(
  db,
  { workspaceId, sessionId, threadId },
  serverName,
  expectedRequestSeq,
  schemaSha256,
  toolsJson,
  toolCount,
  nowMs,
) {
  const throttleCutoff = nowMs - DEFAULT_SCHEMA_TOUCH_THROTTLE_MS;
  const results = await db.batch([
    db
      .prepare(SQL_UPSERT_MCP_TOOL_SCHEMA)
      .bind(workspaceId, schemaSha256, toolsJson, toolCount, nowMs, nowMs, throttleCutoff),
    db
      .prepare(SQL_CAS_COMPLETE_DISCOVERY_READY)
      .bind(
        schemaSha256,
        schemaSha256,
        nowMs,
        workspaceId,
        sessionId,
        threadId,
        serverName,
        expectedRequestSeq,
      ),
  ]);
  return (results[1]?.meta?.changes ?? 0) === 1;
}

export async function advanceCompactionWindowD1(
  db,
  { workspaceId, sessionId, threadId },
  route,
  nowMs,
) {
  const idleExp = nowMs + DEFAULT_MCP_LEASE_IDLE_MS;
  await db.batch([
    db.prepare(SQL_ADVANCE_COMPACTION_WINDOW).bind(nowMs, workspaceId, sessionId, threadId),
    db
      .prepare(SQL_UPSERT_MCP_LEASE_DEMAND)
      .bind(workspaceId, sessionId, route, idleExp, nowMs, nowMs),
  ]);
}
