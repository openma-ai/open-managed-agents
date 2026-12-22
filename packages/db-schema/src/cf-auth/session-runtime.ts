import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Durable Session execution authority shared by the main D1 worker and the
 * SessionDO host.  This table is deliberately part of the control-plane
 * schema: it stores only admitted event batches and lease/fencing metadata,
 * never provider-specific runtime state.
 */
export const managed_session_executions = sqliteTable(
  "managed_session_executions",
  {
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    lane_id: text("lane_id").notNull(),
    id: text("id").notNull(),
    admitted_at_ms: integer("admitted_at_ms").notNull(),
    events_json: text("events_json").notNull(),
    events_fingerprint: text("events_fingerprint").notNull(),
    state: text("state").notNull(),
    attempt_id: text("attempt_id"),
    owner_id: text("owner_id"),
    generation: integer("generation").notNull().default(0),
    attempt_count: integer("attempt_count").notNull().default(0),
    max_attempts: integer("max_attempts").notNull().default(10),
    deadline_at_ms: integer("deadline_at_ms").notNull(),
    claimed_at_ms: integer("claimed_at_ms"),
    lease_expires_at_ms: integer("lease_expires_at_ms"),
    interrupt_requested_at_ms: integer("interrupt_requested_at_ms"),
    settled_at_ms: integer("settled_at_ms"),
    failure: text("failure"),
    held_after_exhausted_ms: integer("held_after_exhausted_ms"),
    /** JSON array of the attempt's sandbox token SHA-256s (#561); reset with the attempt. */
    sandbox_token_hashes: text("sandbox_token_hashes"),
    /** Sealed per-attempt egress CA keypair + public cert PEM (#590); cleared with sandbox_token_hashes. */
    sealed_egress_ca: text("sealed_egress_ca"),
    revision: integer("revision").notNull().default(1),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("managed_session_executions_claim_idx").on(
      table.state,
      table.lease_expires_at_ms,
      table.admitted_at_ms,
      table.id,
    ),
    index("managed_session_executions_session_idx").on(
      table.workspace_id,
      table.session_id,
      table.lane_id,
      table.admitted_at_ms,
      table.id,
    ),
  ],
);

/** Durable dispatcher outbox for tools that execute outside SessionDO.  The
 * request body and result stay in the control plane so a worker can reclaim a
 * lease without asking the model loop to remember in-flight state. */
export const managed_tool_requests = sqliteTable(
  "managed_tool_requests",
  {
    id: text("id").primaryKey(),
    idempotency_key: text("idempotency_key").notNull().unique(),
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    session_thread_id: text("session_thread_id"),
    tool_use_id: text("tool_use_id").notNull(),
    tool_name: text("tool_name").notNull(),
    args_json: text("args_json").notNull(),
    concurrency: text("concurrency").notNull(),
    resource_key: text("resource_key"),
    created_at_ms: integer("created_at_ms").notNull(),
    available_at_ms: integer("available_at_ms").notNull(),
    state: text("state").notNull(),
    attempt_count: integer("attempt_count").notNull().default(0),
    revision: integer("revision").notNull().default(1),
    owner_id: text("owner_id"),
    attempt_id: text("attempt_id"),
    generation: integer("generation"),
    claimed_at_ms: integer("claimed_at_ms"),
    lease_expires_at_ms: integer("lease_expires_at_ms"),
    result_json: text("result_json"),
    published_at_ms: integer("published_at_ms"),
    /** JSON array of the active tool-request claim's sandbox token SHA-256s; reset with the claim. */
    sandbox_token_hashes: text("sandbox_token_hashes"),
    /** Sealed per-attempt egress CA keypair + public cert PEM (#590); cleared with sandbox_token_hashes. */
    sealed_egress_ca: text("sealed_egress_ca"),
    cancelled_at_ms: integer("cancelled_at_ms"),
  },
  (table) => [
    index("managed_tool_requests_poll_idx").on(
      table.state,
      table.available_at_ms,
      table.created_at_ms,
      table.id,
    ),
    index("managed_tool_requests_scope_idx").on(
      table.workspace_id,
      table.session_id,
      table.state,
      table.lease_expires_at_ms,
    ),
    index("managed_tool_requests_publish_idx").on(
      table.state,
      table.published_at_ms,
      table.workspace_id,
      table.session_id,
    ),
  ],
);

/** Per-session row-lock anchor for serializing concurrent tool-request claims on MySQL READ COMMITTED. */
export const managed_tool_request_locks = sqliteTable(
  "managed_tool_request_locks",
  {
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.session_id] }),
  ],
);

/**
 * Rebuildable O(1) per-thread projection derived strictly from committed
 * `managed_session_events` (ADR 0018). Truncating and replaying events
 * `seq = 1..N` reproduces every column deterministically.
 */
export const session_thread_projection = sqliteTable(
  "session_thread_projection",
  {
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    thread_id: text("thread_id").notNull(),
    applied_seq: integer("applied_seq").notNull().default(0),
    phase: text("phase").notNull().default("idle"),
    last_compacted_seq: integer("last_compacted_seq").notNull().default(0),
    active_outcome_id: text("active_outcome_id"),
    active_outcome_event_id: text("active_outcome_event_id"),
    active_outcome_seq: integer("active_outcome_seq"),
    active_outcome_iteration: integer("active_outcome_iteration").notNull().default(0),
    open_worker_count: integer("open_worker_count").notNull().default(0),
    open_client_count: integer("open_client_count").notNull().default(0),
    open_unknown_count: integer("open_unknown_count").notNull().default(0),
    last_status_type: text("last_status_type"),
    last_status_seq: integer("last_status_seq").notNull().default(0),
    last_idle_stop_reason_type: text("last_idle_stop_reason_type"),
    turn_custom_ids_json: text("turn_custom_ids_json").notNull().default("[]"),
    unknown_warning_tool_ids_json: text("unknown_warning_tool_ids_json").notNull().default("[]"),
    ready_kind: text("ready_kind").notNull().default("none"),
    ready_at_ms: integer("ready_at_ms"),
    interrupt_requested_seq: integer("interrupt_requested_seq"),
    usage_input_tokens: integer("usage_input_tokens").notNull().default(0),
    usage_output_tokens: integer("usage_output_tokens").notNull().default(0),
    usage_cache_read_tokens: integer("usage_cache_read_tokens").notNull().default(0),
    usage_cache_creation_tokens: integer("usage_cache_creation_tokens").notNull().default(0),
    claim_owner_id: text("claim_owner_id"),
    claim_attempt_id: text("claim_attempt_id"),
    claim_generation: integer("claim_generation").notNull().default(0),
    claim_expires_at_ms: integer("claim_expires_at_ms"),
    updated_at_ms: integer("updated_at_ms").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.session_id, table.thread_id] }),
    index("idx_session_thread_projection_ready").on(
      table.ready_kind,
      table.ready_at_ms,
      table.claim_expires_at_ms,
    ),
    index("idx_session_thread_projection_session").on(
      table.workspace_id,
      table.session_id,
    ),
  ],
);

/**
 * Sparse rebuildable index of currently open tool / custom / MCP / held calls
 * (ADR 0018). Rows are deleted immediately once the call closes.
 */
export const session_open_calls = sqliteTable(
  "session_open_calls",
  {
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    thread_id: text("thread_id").notNull(),
    call_id: text("call_id").notNull(),
    call_kind: text("call_kind").notNull(),
    lane: text("lane").notNull(),
    state: text("state").notNull(),
    tool_name: text("tool_name").notNull(),
    tool_use_seq: integer("tool_use_seq").notNull(),
    batch_seq: integer("batch_seq").notNull(),
    concurrency: text("concurrency").notNull(),
    resource_key: text("resource_key"),
    external_handle: text("external_handle"),
    has_user_tool_result: integer("has_user_tool_result").notNull().default(0),
    requires_approval: integer("requires_approval").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.session_id, table.thread_id, table.call_id] }),
    index("idx_session_open_calls_thread_seq").on(
      table.workspace_id,
      table.session_id,
      table.thread_id,
      table.tool_use_seq,
    ),
    index("idx_session_open_calls_lane_state").on(
      table.lane,
      table.state,
      table.tool_use_seq,
    ),
  ],
);

/**
 * Ephemeral token-delta Pub/Sub channel (ADR 0019).
 * PostgreSQL promotes this table to UNLOGGED in migration 0039 to skip WAL overhead;
 * SQLite/D1 and MySQL store short-TTL delta chunks cleaned up by scheduled cron.
 */
export const session_ephemeral_deltas = sqliteTable(
  "session_ephemeral_deltas",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    thread_id: text("thread_id"),
    frames_json: text("frames_json").notNull(),
    created_at_ms: integer("created_at_ms").notNull(),
  },
  (table) => [
    index("idx_session_ephemeral_deltas_scope_seq").on(
      table.workspace_id,
      table.session_id,
      table.seq,
    ),
    index("idx_session_ephemeral_deltas_created").on(table.created_at_ms),
  ],
);

/**
 * Durable scheduled wakeups for serverless / stateless hosts (ADR 0019).
 * Named `session_scheduled_wakeups` to avoid colliding with `session_wakeups`
 * owned by `@open-managed-agents/mcp-access-loss`.
 */
export const session_scheduled_wakeups = sqliteTable(
  "session_scheduled_wakeups",
  {
    id: text("id").primaryKey(),
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    kind: text("kind").notNull(),
    prompt: text("prompt").notNull(),
    scheduled_at: text("scheduled_at").notNull(),
    causal_event_id: text("causal_event_id").notNull(),
    fire_at: text("fire_at"),
    cron_expr: text("cron_expr"),
    next_fire_at_ms: integer("next_fire_at_ms").notNull(),
    created_at_ms: integer("created_at_ms").notNull(),
    claim_expires_at_ms: integer("claim_expires_at_ms"),
  },
  (table) => [
    index("idx_session_scheduled_wakeups_scope").on(
      table.workspace_id,
      table.session_id,
    ),
    index("idx_session_scheduled_wakeups_due").on(
      table.next_fire_at_ms,
      table.claim_expires_at_ms,
    ),
  ],
);
