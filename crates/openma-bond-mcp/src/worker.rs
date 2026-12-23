//! Independent EventLog-driven `McpBondWorker` component.
//!
//! Runs identically whether spawned in-process alongside `BrainRunner` (`--role=all`)
//! or deployed in a separate process/pool (`--role=mcp-bond`):
//! 1. Claims `mcp_leases` via CAS monotonic `generation` (isolated from sandbox `work_leases`).
//! 2. Drives `mcp_bond_discovery_v1` ILVM runtime verification on every server discovery/call.
//! 3. Executes readonly `tools/list` with 3-attempt split-budget transient retries and writes
//!    content-addressed `mcp_tool_schemas` + CAS-guarded `thread_mcp_states` (preserving Prompt Cache).
//! 4. Polls `agent.mcp_tool_use` from `StoragePort` EventLog, appends idempotent `session.mcp_delivered`
//!    (`dedupe_key = "mcp_delivered:{call_id}"`), calls `McpTransport::call_tool` ONCE (strict non-replay
//!    on `Ambiguous`), appends `user.mcp_tool_result` (`dedupe_key = "mcp_result:{call_id}"`,
//!    `is_user_input: true`), and wakes the Brain via optional `Notify` / event sink.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use openma_core::generated::mcp_bond_discovery_v1 as mcp_fsm;
use openma_core::mcp_bond::{
    DEFAULT_CONNECTION_COOLDOWN_MS, McpDiscoveryState, ThreadMcpStateRecord,
};
use openma_core::protocol::SessionEventRecord;
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadKey};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;

use crate::store::McpBondStore;
use crate::transport::{McpCallOutcome, McpListOutcome, McpTransport};

/// Optional volatile fanout hook invoked after durable EventLog writes (e.g. `SessionDoorbell`
/// when co-located in the same process; no-op in isolated multi-process deployments).
#[async_trait]
pub trait McpEventSink: Send + Sync {
    async fn on_events_committed(&self, events: &[SessionEventRecord]);
}

#[derive(Debug, Clone)]
pub struct McpWorkerConfig {
    pub route: String,
    pub owner_id: String,
    pub lease_ttl_ms: i64,
    pub poll_interval: Duration,
    pub max_list_attempts: usize,
    pub retry_backoff: Duration,
}

impl Default for McpWorkerConfig {
    fn default() -> Self {
        Self {
            route: "cloud".to_string(),
            owner_id: "mcp_worker_1".to_string(),
            lease_ttl_ms: 30_000,
            poll_interval: Duration::from_millis(50),
            max_list_attempts: 3,
            retry_backoff: Duration::from_millis(15),
        }
    }
}

pub struct McpBondWorker {
    storage: Arc<dyn StoragePort>,
    mcp_store: Arc<dyn McpBondStore>,
    transport: Arc<dyn McpTransport>,
    mcp_wake: Arc<Notify>,
    brain_wake: Arc<Notify>,
    mcp_ready_notify: Arc<Notify>,
    event_sink: Option<Arc<dyn McpEventSink>>,
    config: McpWorkerConfig,
    ev_seq: AtomicU64,
}

impl McpBondWorker {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        storage: Arc<dyn StoragePort>,
        mcp_store: Arc<dyn McpBondStore>,
        transport: Arc<dyn McpTransport>,
        mcp_wake: Arc<Notify>,
        brain_wake: Arc<Notify>,
        mcp_ready_notify: Arc<Notify>,
        event_sink: Option<Arc<dyn McpEventSink>>,
        config: McpWorkerConfig,
    ) -> Self {
        Self {
            storage,
            mcp_store,
            transport,
            mcp_wake,
            brain_wake,
            mcp_ready_notify,
            event_sink,
            config,
            ev_seq: AtomicU64::new(1),
        }
    }

    fn now_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    fn next_ev_id(&self, tag: &str) -> String {
        let n = self.ev_seq.fetch_add(1, Ordering::Relaxed);
        format!("sevt_mcp_{tag}_{}_{n}", self.now_ms())
    }

    pub async fn run_until<F: std::future::Future<Output = ()>>(self: Arc<Self>, shutdown: F) {
        tokio::pin!(shutdown);
        loop {
            let processed = self.tick_once().await;
            if processed > 0 {
                continue;
            }
            tokio::select! {
                _ = &mut shutdown => break,
                _ = self.mcp_wake.notified() => {}
                _ = tokio::time::sleep(self.config.poll_interval) => {}
            }
        }
    }

    /// Claims ready MCP leases for `config.route` and drives pending discovery + EventLog `tools/call`s.
    pub async fn tick_once(&self) -> usize {
        let now = self.now_ms();
        let leases = match self
            .mcp_store
            .list_pending_leases(&self.config.route, now, 16)
            .await
        {
            Ok(l) => l,
            Err(_) => return 0,
        };
        let mut processed = 0;
        for lease in leases {
            let claimed = match self
                .mcp_store
                .acquire_mcp_lease(
                    &lease.workspace_id,
                    &lease.session_id,
                    &lease.route,
                    lease.generation,
                    &self.config.owner_id,
                    now,
                    self.config.lease_ttl_ms,
                )
                .await
            {
                Ok(c) => c,
                Err(_) => continue,
            };
            let handled_demand = claimed.pending_demand;
            self.process_session(&claimed.workspace_id, &claimed.session_id, claimed.generation)
                .await;
            let _ = self
                .mcp_store
                .release_mcp_lease(
                    &claimed.workspace_id,
                    &claimed.session_id,
                    &claimed.route,
                    claimed.generation,
                    &self.config.owner_id,
                    handled_demand,
                    self.now_ms(),
                )
                .await;
            processed += 1;
        }
        processed
    }

    async fn process_session(&self, workspace_id: &str, session_id: &str, lease_generation: u64) {
        let states = match self
            .mcp_store
            .list_session_mcp_states(workspace_id, session_id)
            .await
        {
            Ok(s) => s,
            Err(_) => return,
        };

        // 1. Process pending `tools/list` discoveries (3-attempt split-budget transient retry)
        let mut threads_seen = BTreeSet::new();
        let mut server_transports = std::collections::BTreeMap::new();
        for st in &states {
            threads_seen.insert(st.thread_id.clone());
            server_transports.insert(st.server_name.clone(), st.transport_json.clone());
            if st.status == McpDiscoveryState::Pending {
                self.run_discovery_for_server(st).await;
            }
        }
        if threads_seen.is_empty() {
            threads_seen.insert("main".to_string());
        }

        // 2. Scan EventLog for undelivered `agent.mcp_tool_use` calls on each thread
        for thread_id in threads_seen {
            let key = ThreadKey::new(workspace_id, session_id, &thread_id);
            self.process_thread_tool_calls(&key, lease_generation, &server_transports)
                .await;
        }
    }

    async fn run_discovery_for_server(&self, st: &ThreadMcpStateRecord) {
        // Drive online ILVM Runtime Verification (`mcp_bond_discovery_v1::Machine`)
        let mut fsm = mcp_fsm::Machine::new();
        let mut ok_port = mcp_fsm::InMemoryPort::new();
        let _ = mcp_fsm::drive_with_port(&mut fsm, mcp_fsm::Input::StartEnqueueWarmup, &mut ok_port, 8);
        let _ = mcp_fsm::drive_with_port(&mut fsm, mcp_fsm::Input::StartAcquireMcpLease, &mut ok_port, 8);

        let key = ThreadKey::new(&st.workspace_id, &st.session_id, &st.thread_id);
        let max_attempts = self.config.max_list_attempts.max(1);

        for attempt in 0..max_attempts {
            match self
                .transport
                .list_tools(&st.server_name, &st.transport_json)
                .await
            {
                McpListOutcome::Ok(tools) => {
                    let _ = mcp_fsm::drive_with_port(
                        &mut fsm,
                        mcp_fsm::Input::StartRunToolsList,
                        &mut ok_port,
                        8,
                    );
                    debug_assert!(fsm.check_invariants().is_ok());

                    let tools_json = serde_json::to_string(&tools).unwrap_or_else(|_| "[]".into());
                    let schema_sha256 = sha256_hex(&tools_json);
                    let now = self.now_ms();
                    if self
                        .mcp_store
                        .put_tool_schema(
                            &st.workspace_id,
                            &schema_sha256,
                            &tools_json,
                            tools.len() as u64,
                            now,
                        )
                        .await
                        .is_ok()
                    {
                        let _ = self
                            .mcp_store
                            .cas_complete_discovery_ready(
                                &key,
                                &st.server_name,
                                st.request_seq,
                                &schema_sha256,
                                now,
                            )
                            .await;
                        self.mcp_ready_notify.notify_waiters();
                        self.brain_wake.notify_one();
                    }
                    return;
                }
                McpListOutcome::AuthFailed { code, message } => {
                    // 401/403 fast-fail: ZERO retry, ZERO network cooldown
                    let mut rej_port =
                        mcp_fsm::InMemoryPort::with_outcomes(vec![mcp_fsm::EffectOutcome::Rejected]);
                    let _ = mcp_fsm::drive_with_port(
                        &mut fsm,
                        mcp_fsm::Input::StartRunToolsList,
                        &mut rej_port,
                        8,
                    );
                    debug_assert!(fsm.check_invariants().is_ok());

                    let _ = self
                        .mcp_store
                        .cas_fail_discovery(
                            &key,
                            &st.server_name,
                            st.request_seq,
                            true,
                            None,
                            &code,
                            &message,
                            self.now_ms(),
                        )
                        .await;
                    self.mcp_ready_notify.notify_waiters();
                    self.brain_wake.notify_one();
                    return;
                }
                McpListOutcome::TransientError { code, message } => {
                    let mut amb_port = mcp_fsm::InMemoryPort::with_outcomes(vec![
                        mcp_fsm::EffectOutcome::Ambiguous,
                    ]);
                    let _ = mcp_fsm::drive_with_port(
                        &mut fsm,
                        mcp_fsm::Input::StartRunToolsList,
                        &mut amb_port,
                        8,
                    );
                    debug_assert!(fsm.check_invariants().is_ok());

                    if attempt + 1 < max_attempts {
                        tokio::time::sleep(self.config.retry_backoff).await;
                        continue;
                    }
                    let now = self.now_ms();
                    let cooldown = now + (DEFAULT_CONNECTION_COOLDOWN_MS as i64);
                    let _ = self
                        .mcp_store
                        .cas_fail_discovery(
                            &key,
                            &st.server_name,
                            st.request_seq,
                            false,
                            Some(cooldown),
                            &code,
                            &message,
                            now,
                        )
                        .await;
                    self.mcp_ready_notify.notify_waiters();
                    self.brain_wake.notify_one();
                    return;
                }
            }
        }
    }

    async fn process_thread_tool_calls(
        &self,
        key: &ThreadKey,
        lease_generation: u64,
        server_transports: &std::collections::BTreeMap<String, serde_json::Value>,
    ) {
        let events = match self.storage.list_thread_events(key, 0).await {
            Ok(evs) => evs,
            Err(_) => return,
        };

        let mut delivered_calls = BTreeSet::new();
        let mut completed_calls = BTreeSet::new();
        for ev in &events {
            if ev.event_type == "session.mcp_delivered" {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    delivered_calls.insert(cid.to_string());
                }
            } else if ev.event_type == "user.mcp_tool_result" {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    completed_calls.insert(cid.to_string());
                }
            }
        }

        for ev in &events {
            if ev.event_type != "agent.mcp_tool_use" {
                continue;
            }
            let Some(call_id) = ev.payload.get("call_id").and_then(|v| v.as_str()) else {
                continue;
            };
            if delivered_calls.contains(call_id) || completed_calls.contains(call_id) {
                // Strictly NEVER replay a call that was already delivered or completed!
                continue;
            }
            let server_name = ev
                .payload
                .get("server_name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let tool_name = ev
                .payload
                .get("tool_name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let arguments = ev
                .payload
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));

            // Step 1: Atomically mark `session.mcp_delivered` BEFORE outbound call (UK first-writer-wins)
            let delivered_ev = NewEventInput {
                event_id: self.next_ev_id("deliv"),
                event_type: "session.mcp_delivered".to_string(),
                dedupe_key: Some(format!("mcp_delivered:{call_id}")),
                payload: serde_json::json!({
                    "call_id": call_id,
                    "server_name": server_name,
                    "tool_name": tool_name,
                    "lease_generation": lease_generation,
                    "worker_id": self.config.owner_id
                }),
                is_user_input: false,
                created_at_ms: self.now_ms(),
            };
            match self.append_event_cas(key, delivered_ev).await {
                Ok(committed) => {
                    self.notify_committed(&committed).await;
                }
                Err(StorageError::Duplicate(_)) => {
                    // Another worker already claimed delivery — strictly abort without replaying!
                    continue;
                }
                Err(_) => continue,
            }

            // Step 2: Execute `tools/call` ONCE via isolated McpTransport (strict non-replay on Ambiguous)
            let transport_cfg = server_transports
                .get(server_name)
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));

            let result_payload = match self
                .transport
                .call_tool(server_name, &transport_cfg, tool_name, &arguments)
                .await
            {
                McpCallOutcome::Ok { output } => serde_json::json!({
                    "call_id": call_id,
                    "server_name": server_name,
                    "tool_name": tool_name,
                    "status": "ok",
                    "output": output
                }),
                McpCallOutcome::AuthFailed { code, message } => {
                    let _ = self
                        .mcp_store
                        .mark_needs_reprobe(key, server_name, self.now_ms())
                        .await;
                    serde_json::json!({
                        "call_id": call_id,
                        "server_name": server_name,
                        "tool_name": tool_name,
                        "status": "error",
                        "error_code": code,
                        "error_message": message
                    })
                }
                McpCallOutcome::Rejected { code, message } => {
                    let _ = self
                        .mcp_store
                        .mark_needs_reprobe(key, server_name, self.now_ms())
                        .await;
                    serde_json::json!({
                        "call_id": call_id,
                        "server_name": server_name,
                        "tool_name": tool_name,
                        "status": "error",
                        "error_code": code,
                        "error_message": message
                    })
                }
                McpCallOutcome::Ambiguous { reason } => {
                    let _ = self
                        .mcp_store
                        .mark_needs_reprobe(key, server_name, self.now_ms())
                        .await;
                    serde_json::json!({
                        "call_id": call_id,
                        "server_name": server_name,
                        "tool_name": tool_name,
                        "status": "ambiguous",
                        "reason": reason
                    })
                }
            };

            // Step 3: Append first-writer-wins `user.mcp_tool_result` (`is_user_input: true`) to EventLog
            let result_ev = NewEventInput {
                event_id: self.next_ev_id("res"),
                event_type: "user.mcp_tool_result".to_string(),
                dedupe_key: Some(format!("mcp_result:{call_id}")),
                payload: result_payload,
                is_user_input: true,
                created_at_ms: self.now_ms(),
            };
            if let Ok(committed) = self.append_event_cas(key, result_ev).await {
                self.notify_committed(&committed).await;
                self.brain_wake.notify_one();
            }
        }
    }

    async fn append_event_cas(
        &self,
        key: &ThreadKey,
        ev: NewEventInput,
    ) -> Result<Vec<SessionEventRecord>, StorageError> {
        for _ in 0..6 {
            let head = self.storage.read_head(key).await?;
            match self
                .storage
                .append_user_events(key, head.applied_seq, std::slice::from_ref(&ev), self.now_ms())
                .await
            {
                Ok((_head, committed)) => return Ok(committed),
                Err(StorageError::CasConflict { .. }) => continue,
                Err(e) => return Err(e),
            }
        }
        Err(StorageError::CasConflict {
            entity: "session_events",
            detail: "mcp worker append exhausted CAS retries".to_string(),
        })
    }

    async fn notify_committed(&self, events: &[SessionEventRecord]) {
        if let Some(sink) = &self.event_sink {
            sink.on_events_committed(events).await;
        }
    }
}

fn sha256_hex(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    hex::encode(hasher.finalize())
}
