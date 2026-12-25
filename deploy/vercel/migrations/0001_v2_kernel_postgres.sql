-- Auto-generated from Ring 1 Rust WASM (`openma_core::schema::render_v2_kernel_ddl(Postgres)`).

-- Zero foreign keys, physical surrogate `pk` isolated from all domain logic.



CREATE TABLE IF NOT EXISTS sessions (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_version BIGINT NOT NULL,
  config_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, session_id)
);

CREATE TABLE IF NOT EXISTS session_events (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  thread_seq BIGINT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  dedupe_key TEXT,
  payload_json TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  CONSTRAINT uk_se_thread_seq UNIQUE (workspace_id, session_id, thread_id, thread_seq),
  CONSTRAINT uk_se_event_id UNIQUE (workspace_id, session_id, event_id),
  CONSTRAINT uk_se_dedupe_key UNIQUE (workspace_id, session_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_se_session_time ON session_events (workspace_id, session_id, created_at_ms, event_id);

CREATE TABLE IF NOT EXISTS session_threads (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  applied_seq BIGINT NOT NULL DEFAULT 0,
  base_seq BIGINT NOT NULL DEFAULT 0,
  settled_seq BIGINT NOT NULL DEFAULT 0,
  calls_settled_seq BIGINT NOT NULL DEFAULT 0,
  last_input_seq BIGINT NOT NULL DEFAULT 0,
  consumed_input_seq BIGINT NOT NULL DEFAULT 0,
  outcome_seq BIGINT NOT NULL DEFAULT 0,
  outcome_iteration BIGINT NOT NULL DEFAULT 0,
  interrupt_seq BIGINT NOT NULL DEFAULT 0,
  active_turn_id TEXT,
  phase TEXT NOT NULL,
  ready_kind TEXT NOT NULL,
  wake_at_ms BIGINT,
  open_calls_count BIGINT NOT NULL DEFAULT 0,
  archived_seq BIGINT NOT NULL DEFAULT 0,
  archive_manifest_key TEXT,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, session_id, thread_id)
);

CREATE INDEX IF NOT EXISTS idx_st_ready_wake ON session_threads (ready_kind, wake_at_ms);

CREATE INDEX IF NOT EXISTS idx_st_ws_ready_wake ON session_threads (workspace_id, ready_kind, wake_at_ms);

CREATE INDEX IF NOT EXISTS idx_st_ws_phase_updated ON session_threads (workspace_id, phase, updated_at_ms);

CREATE TABLE IF NOT EXISTS session_thread_leases (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  epoch BIGINT NOT NULL DEFAULT 0,
  owner_id TEXT,
  lease_expires_at_ms BIGINT NOT NULL DEFAULT 0,
  last_heartbeat_ms BIGINT NOT NULL DEFAULT 0,
  UNIQUE (workspace_id, session_id, thread_id)
);

CREATE TABLE IF NOT EXISTS agents (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  latest_version BIGINT NOT NULL,
  archived_at_ms BIGINT,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, agent_id)
);

CREATE TABLE IF NOT EXISTS agent_versions (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  version BIGINT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  harness TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, agent_id, version)
);

CREATE TABLE IF NOT EXISTS vaults (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, vault_id)
);

CREATE TABLE IF NOT EXISTS credentials (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  display_name TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, vault_id, credential_id)
);

CREATE TABLE IF NOT EXISTS skills (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  name TEXT NOT NULL,
  latest_version BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, skill_id)
);

CREATE TABLE IF NOT EXISTS skill_versions (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  version BIGINT NOT NULL,
  blob_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, skill_id, version)
);

CREATE TABLE IF NOT EXISTS files (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  blob_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, file_id)
);

CREATE TABLE IF NOT EXISTS memory_stores (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, store_id)
);

CREATE TABLE IF NOT EXISTS memories (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  version BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, store_id, memory_id),
  UNIQUE (workspace_id, store_id, path)
);

CREATE TABLE IF NOT EXISTS memory_versions (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  version BIGINT NOT NULL,
  content_sha256 TEXT,
  inline_content TEXT,
  redacted_at_ms BIGINT,
  created_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, store_id, version_id)
);

CREATE TABLE IF NOT EXISTS bonds (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  bond_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  config_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, bond_id)
);

CREATE TABLE IF NOT EXISTS usage_events (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  usage_event_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens BIGINT NOT NULL,
  output_tokens BIGINT NOT NULL,
  cost_picodollars BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  UNIQUE (workspace_id, usage_event_id)
);

CREATE TABLE IF NOT EXISTS kv_entries (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  namespace TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  UNIQUE (namespace, entry_key)
);

CREATE TABLE IF NOT EXISTS leader_leases (
  pk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lease_key TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  epoch BIGINT NOT NULL DEFAULT 0,
  expires_at_ms BIGINT NOT NULL,
  UNIQUE (lease_key)
);

