// Official Anthropic Managed Agents persistence (Node PostgreSQL).

import { bigint, customType, index, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array }>({
  dataType: () => "bytea",
});

export const managed_agents = pgTable(
  "managed_agents",
  {
    id: text("id").primaryKey().notNull(),
    workspace_id: text("workspace_id").notNull(),
    document: text("document").notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    index("idx_managed_agents_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_agent_versions = pgTable(
  "managed_agent_versions",
  {
    agent_id: text("agent_id").notNull(),
    workspace_id: text("workspace_id").notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    document: text("document").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.agent_id, table.version] }),
    index("idx_managed_agent_versions_workspace_agent").on(
      table.workspace_id,
      table.agent_id,
      table.version,
    ),
  ],
);

export const managed_files = pgTable(
  "managed_files",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    scope_id: text("scope_id"),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_files_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
    index("idx_managed_files_workspace_scope_created_id").on(
      table.workspace_id,
      table.scope_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_environments = pgTable(
  "managed_environments",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_environments_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_memory_stores = pgTable(
  "managed_memory_stores",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_memory_stores_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_memories = pgTable(
  "managed_memories",
  {
    workspace_id: text("workspace_id").notNull(),
    memory_store_id: text("memory_store_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    path: text("path").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_memories_workspace_store_updated_id").on(
      table.workspace_id,
      table.memory_store_id,
      table.updated_at,
      table.id,
    ),
    uniqueIndex("idx_managed_memories_workspace_store_path").on(
      table.workspace_id,
      table.memory_store_id,
      table.path,
    ),
  ],
);

export const managed_memory_versions = pgTable(
  "managed_memory_versions",
  {
    workspace_id: text("workspace_id").notNull(),
    memory_store_id: text("memory_store_id").notNull(),
    id: text("id").notNull(),
    memory_id: text("memory_id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    operation: text("operation").notNull(),
    actor_kind: text("actor_kind").notNull(),
    actor_id: text("actor_id").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    redacted_at: bigint("redacted_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_memory_versions_workspace_store_created_id").on(
      table.workspace_id,
      table.memory_store_id,
      table.created_at,
      table.id,
    ),
    index("idx_managed_memory_versions_workspace_memory_created_id").on(
      table.workspace_id,
      table.memory_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_skills = pgTable(
  "managed_skills",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    source: text("source").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_skills_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_skill_versions = pgTable(
  "managed_skill_versions",
  {
    workspace_id: text("workspace_id").notNull(),
    skill_id: text("skill_id").notNull(),
    id: text("id").notNull(),
    version: text("version").notNull(),
    document: text("document").notNull(),
    archive: bytea("archive").notNull(),
    archive_filename: text("archive_filename").notNull(),
    archive_media_type: text("archive_media_type").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspace_id, table.skill_id, table.version],
    }),
    uniqueIndex("idx_managed_skill_versions_workspace_id").on(
      table.workspace_id,
      table.id,
    ),
    index("idx_managed_skill_versions_workspace_skill_created_id").on(
      table.workspace_id,
      table.skill_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_deployments = pgTable(
  "managed_deployments",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    sealed_resource_secrets: text("sealed_resource_secrets").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    agent_id: text("agent_id").notNull(),
    status: text("status").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_deployments_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
    index("idx_managed_deployments_workspace_agent_created_id").on(
      table.workspace_id,
      table.agent_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_deployment_runs = pgTable(
  "managed_deployment_runs",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    deployment_id: text("deployment_id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    has_error: bigint("has_error", { mode: "number" }).notNull(),
    trigger_type: text("trigger_type").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_deployment_runs_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
    index("idx_managed_deployment_runs_workspace_deployment_created_id").on(
      table.workspace_id,
      table.deployment_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_environment_work = pgTable(
  "managed_environment_work",
  {
    workspace_id: text("workspace_id").notNull(),
    environment_id: text("environment_id").notNull(),
    id: text("id").notNull(),
    session_id: text("session_id"),
    document: text("document").notNull(),
    sealed_secret: text("sealed_secret").notNull(),
    claim_at: bigint("claim_at", { mode: "number" }),
    claim_worker_id: text("claim_worker_id"),
    claim_generation: bigint("claim_generation", { mode: "number" })
      .notNull()
      .default(0),
    heartbeat_ttl_seconds: bigint("heartbeat_ttl_seconds", {
      mode: "number",
    }).notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    state: text("state").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    /** Runtime Host restore pointer, written under the Work claim (ADR 0005). */
    runtime_publication_json: text("runtime_publication_json"),
    /** Sandbox token hashes of the current claim; reset by every claim. */
    sandbox_token_hashes: text("sandbox_token_hashes"),
    /** Sealed per-attempt egress CA keypair + public cert PEM (#590); cleared with sandbox_token_hashes. */
    sealed_egress_ca: text("sealed_egress_ca"),
    /** SHA-256 hex digest of the current opaque Work sessions_token (#561); reset on claim/stop. */
    work_token_hash: text("work_token_hash"),
    /** Epoch-ms expiration of the current opaque Work sessions_token (#561). */
    work_token_expires_at: bigint("work_token_expires_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_environment_work_queue").on(
      table.workspace_id,
      table.environment_id,
      table.state,
      table.claim_at,
      table.created_at,
      table.id,
    ),
    index("idx_managed_environment_work_created_id").on(
      table.workspace_id,
      table.environment_id,
      table.created_at,
      table.id,
    ),
    index("idx_managed_environment_work_session").on(
      table.workspace_id,
      table.session_id,
      table.state,
      table.created_at,
      table.id,
    ),
    index("idx_managed_environment_work_token_hash").on(table.work_token_hash),
  ],
);

export const managed_environment_work_workers = pgTable(
  "managed_environment_work_workers",
  {
    workspace_id: text("workspace_id").notNull(),
    environment_id: text("environment_id").notNull(),
    worker_id: text("worker_id").notNull(),
    last_polled_at: bigint("last_polled_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspace_id, table.environment_id, table.worker_id],
    }),
    index("idx_managed_environment_work_workers_activity").on(
      table.workspace_id,
      table.environment_id,
      table.last_polled_at,
    ),
  ],
);

export const managed_dreams = pgTable(
  "managed_dreams",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    status: text("status").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_dreams_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
    index("idx_managed_dreams_workspace_status_created_id").on(
      table.workspace_id,
      table.status,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_tunnels = pgTable(
  "managed_tunnels",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_tunnels_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_vaults = pgTable(
  "managed_vaults",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_vaults_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_credentials = pgTable(
  "managed_credentials",
  {
    workspace_id: text("workspace_id").notNull(),
    vault_id: text("vault_id").notNull(),
    id: text("id").notNull(),
    sealed_document: text("sealed_document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_credentials_workspace_vault_created_id").on(
      table.workspace_id,
      table.vault_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_user_profiles = pgTable(
  "managed_user_profiles",
  {
    workspace_id: text("workspace_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.id] }),
    index("idx_managed_user_profiles_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_sessions = pgTable(
  "managed_sessions",
  {
    id: text("id").primaryKey().notNull(),
    workspace_id: text("workspace_id").notNull(),
    document: text("document").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    agent_id: text("agent_id").notNull(),
    agent_version: bigint("agent_version", { mode: "number" }).notNull(),
    environment_id: text("environment_id").notNull(),
    deployment_id: text("deployment_id"),
    status: text("status").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    index("idx_managed_sessions_workspace_created_id").on(
      table.workspace_id,
      table.created_at,
      table.id,
    ),
    index("idx_managed_sessions_workspace_agent").on(
      table.workspace_id,
      table.agent_id,
      table.agent_version,
    ),
  ],
);

export const managed_session_memory_stores = pgTable(
  "managed_session_memory_stores",
  {
    session_id: text("session_id").notNull(),
    workspace_id: text("workspace_id").notNull(),
    memory_store_id: text("memory_store_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.memory_store_id] }),
    index("idx_managed_session_memory_stores_workspace_store").on(
      table.workspace_id,
      table.memory_store_id,
      table.session_id,
    ),
  ],
);

export const managed_session_initial_events = pgTable(
  "managed_session_initial_events",
  {
    session_id: text("session_id").notNull(),
    workspace_id: text("workspace_id").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    document: text("document").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.sequence] }),
  ],
);

export const managed_session_events = pgTable(
  "managed_session_events",
  {
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    thread_id: text("thread_id"),
    id: text("id").notNull(),
    type: text("type").notNull(),
    document: text("document").notNull(),
    processed_at: bigint("processed_at", { mode: "number" }).notNull(),
    /** Immutable per-session monotonic commit sequence (ADR 0018); never mutated by markProcessed. */
    event_seq: bigint("event_seq", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.session_id, table.id] }),
    index("idx_managed_session_events_workspace_session_time_id").on(
      table.workspace_id,
      table.session_id,
      table.processed_at,
      table.id,
    ),
    index("idx_managed_session_events_workspace_session_type_time_id").on(
      table.workspace_id,
      table.session_id,
      table.type,
      table.processed_at,
      table.id,
    ),
    index("idx_managed_session_events_workspace_thread_time_id").on(
      table.workspace_id,
      table.session_id,
      table.thread_id,
      table.processed_at,
      table.id,
    ),
    index("idx_managed_session_events_workspace_session_seq").on(
      table.workspace_id,
      table.session_id,
      table.event_seq,
    ),
  ],
);

export const managed_session_threads = pgTable(
  "managed_session_threads",
  {
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    id: text("id").notNull(),
    document: text("document").notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
    archived_at: bigint("archived_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.workspace_id, table.session_id, table.id] }),
    index("idx_managed_session_threads_workspace_session_created_id").on(
      table.workspace_id,
      table.session_id,
      table.created_at,
      table.id,
    ),
  ],
);

export const managed_session_resource_secrets = pgTable(
  "managed_session_resource_secrets",
  {
    workspace_id: text("workspace_id").notNull(),
    session_id: text("session_id").notNull(),
    resource_id: text("resource_id").notNull(),
    secret_type: text("secret_type").notNull(),
    sealed_value: text("sealed_value").notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspace_id, table.session_id, table.resource_id],
    }),
    index("idx_managed_session_resource_secrets_workspace_session").on(
      table.workspace_id,
      table.session_id,
    ),
  ],
);
