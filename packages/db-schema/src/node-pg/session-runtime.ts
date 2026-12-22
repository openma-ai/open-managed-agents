import { bigint, bigserial, index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";

/** Node-only durable execution outbox and lease state. */
export const managed_session_executions = pgTable(
  "managed_session_executions",
  {
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    lane_id: text("lane_id").notNull(),
    id: text("id").notNull(),
    admitted_at_ms: bigint("admitted_at_ms", { mode: "number" }).notNull(),
    events_json: text("events_json").notNull(),
    events_fingerprint: text("events_fingerprint").notNull(),
    state: text("state").notNull(),
    attempt_id: text("attempt_id"),
    owner_id: text("owner_id"),
    generation: bigint("generation", { mode: "number" }).notNull().default(0),
    attempt_count: bigint("attempt_count", { mode: "number" }).notNull().default(0),
    max_attempts: bigint("max_attempts", { mode: "number" }).notNull().default(10),
    deadline_at_ms: bigint("deadline_at_ms", { mode: "number" }).notNull(),
    claimed_at_ms: bigint("claimed_at_ms", { mode: "number" }),
    lease_expires_at_ms: bigint("lease_expires_at_ms", { mode: "number" }),
    interrupt_requested_at_ms: bigint("interrupt_requested_at_ms", { mode: "number" }),
    settled_at_ms: bigint("settled_at_ms", { mode: "number" }),
    failure: text("failure"),
    held_after_exhausted_ms: bigint("held_after_exhausted_ms", { mode: "number" }),
    /** JSON array of the attempt's sandbox token SHA-256s (#561); reset with the attempt. */
    sandbox_token_hashes: text("sandbox_token_hashes"),
    /** Sealed per-attempt egress CA keypair + public cert PEM (#590); cleared with sandbox_token_hashes. */
    sealed_egress_ca: text("sealed_egress_ca"),
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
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

/** Durable dispatcher outbox for externally executed tools. */
export const managed_tool_requests = pgTable(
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
    created_at_ms: bigint("created_at_ms", { mode: "number" }).notNull(),
    available_at_ms: bigint("available_at_ms", { mode: "number" }).notNull(),
    state: text("state").notNull(),
    attempt_count: bigint("attempt_count", { mode: "number" }).notNull().default(0),
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
    owner_id: text("owner_id"),
    attempt_id: text("attempt_id"),
    generation: bigint("generation", { mode: "number" }),
    claimed_at_ms: bigint("claimed_at_ms", { mode: "number" }),
    lease_expires_at_ms: bigint("lease_expires_at_ms", { mode: "number" }),
    result_json: text("result_json"),
    published_at_ms: bigint("published_at_ms", { mode: "number" }),
    /** JSON array of the active tool-request claim's sandbox token SHA-256s; reset with the claim. */
    sandbox_token_hashes: text("sandbox_token_hashes"),
    /** Sealed per-attempt egress CA keypair + public cert PEM (#590); cleared with sandbox_token_hashes. */
    sealed_egress_ca: text("sealed_egress_ca"),
    cancelled_at_ms: bigint("cancelled_at_ms", { mode: "number" }),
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
export const managed_tool_request_locks = pgTable(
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
 * `managed_session_events` (ADR 0018).
 */
export const session_thread_projection = pgTable(
  "session_thread_projection",
  {
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    thread_id: text("thread_id").notNull(),
    applied_seq: bigint("applied_seq", { mode: "number" }).notNull().default(0),
    phase: text("phase").notNull().default("idle"),
    last_compacted_seq: bigint("last_compacted_seq", { mode: "number" }).notNull().default(0),
    active_outcome_id: text("active_outcome_id"),
    active_outcome_event_id: text("active_outcome_event_id"),
    active_outcome_seq: bigint("active_outcome_seq", { mode: "number" }),
    active_outcome_iteration: bigint("active_outcome_iteration", { mode: "number" }).notNull().default(0),
    open_worker_count: bigint("open_worker_count", { mode: "number" }).notNull().default(0),
    open_client_count: bigint("open_client_count", { mode: "number" }).notNull().default(0),
    open_unknown_count: bigint("open_unknown_count", { mode: "number" }).notNull().default(0),
    last_status_type: text("last_status_type"),
    last_status_seq: bigint("last_status_seq", { mode: "number" }).notNull().default(0),
    last_idle_stop_reason_type: text("last_idle_stop_reason_type"),
    turn_custom_ids_json: text("turn_custom_ids_json").notNull().default("[]"),
    unknown_warning_tool_ids_json: text("unknown_warning_tool_ids_json").notNull().default("[]"),
    ready_kind: text("ready_kind").notNull().default("none"),
    ready_at_ms: bigint("ready_at_ms", { mode: "number" }),
    interrupt_requested_seq: bigint("interrupt_requested_seq", { mode: "number" }),
    usage_input_tokens: bigint("usage_input_tokens", { mode: "number" }).notNull().default(0),
    usage_output_tokens: bigint("usage_output_tokens", { mode: "number" }).notNull().default(0),
    usage_cache_read_tokens: bigint("usage_cache_read_tokens", { mode: "number" }).notNull().default(0),
    usage_cache_creation_tokens: bigint("usage_cache_creation_tokens", { mode: "number" }).notNull().default(0),
    claim_owner_id: text("claim_owner_id"),
    claim_attempt_id: text("claim_attempt_id"),
    claim_generation: bigint("claim_generation", { mode: "number" }).notNull().default(0),
    claim_expires_at_ms: bigint("claim_expires_at_ms", { mode: "number" }),
    updated_at_ms: bigint("updated_at_ms", { mode: "number" }).notNull().default(0),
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
export const session_open_calls = pgTable(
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
    tool_use_seq: bigint("tool_use_seq", { mode: "number" }).notNull(),
    batch_seq: bigint("batch_seq", { mode: "number" }).notNull(),
    concurrency: text("concurrency").notNull(),
    resource_key: text("resource_key"),
    external_handle: text("external_handle"),
    has_user_tool_result: bigint("has_user_tool_result", { mode: "number" }).notNull().default(0),
    requires_approval: bigint("requires_approval", { mode: "number" }).notNull().default(0),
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
 * Promoted to `UNLOGGED` in PostgreSQL migration 0039 so transient deltas skip WAL.
 */
export const session_ephemeral_deltas = pgTable(
  "session_ephemeral_deltas",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    thread_id: text("thread_id"),
    frames_json: text("frames_json").notNull(),
    created_at_ms: bigint("created_at_ms", { mode: "number" }).notNull(),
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
export const session_scheduled_wakeups = pgTable(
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
    next_fire_at_ms: bigint("next_fire_at_ms", { mode: "number" }).notNull(),
    created_at_ms: bigint("created_at_ms", { mode: "number" }).notNull(),
    claim_expires_at_ms: bigint("claim_expires_at_ms", { mode: "number" }),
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
