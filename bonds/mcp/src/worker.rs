//! Independent EventLog-driven `McpBondWorker` component.
//!
//! Runs identically whether spawned in-process alongside `EpisodeController` (`--role=all`)
//! or deployed in a separate process/pool (`--role=mcp-bond`):
//! 1. Claims `mcp_leases` via CAS monotonic `generation` (isolated from sandbox `work_leases`).
//! 2. Drives `mcp_bond_discovery_v1` ILVM runtime verification on every server discovery/call.
//! 3. Executes readonly `tools/list` with 3-attempt split-budget transient retries and writes
//!    content-addressed `mcp_tool_schemas` + CAS-guarded `thread_mcp_states` (preserving Prompt Cache).
//! 4. Polls `agent.mcp_tool_use` from `StoragePort` EventLog, appends idempotent `session.mcp_delivered`
//!    (`dedupe_key = "mcp_delivered:{call_id}"`), calls `McpTransport::call_tool` ONCE (strict non-replay
//!    on `Ambiguous`), appends `user.mcp_tool_result` (`dedupe_key = "mcp_result:{call_id}"`,
//!    `is_user_input: true`), and wakes the `EpisodeController` via optional `Notify` / event sink.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use openma_core::pomdp::{
    Action, ActionEffectClass, ScoreboardDag, SpeculativePrefetchKey, ToolHintProfile,
    classify_mcp_hints,
};
use openma_core::protocol::SessionEventRecord;
use openma_storage::prefetch::PrefetchStagingPort;
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadKey};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use tokio::task::JoinSet;

use crate::contract::{
    DEFAULT_CONNECTION_COOLDOWN_MS, McpDiscoveryState, McpToolDefinition, ThreadMcpStateRecord,
};
use crate::generated::mcp_bond_discovery_v1 as mcp_fsm;
use crate::security::{DEFAULT_MCP_MAX_INLINE_RESULT_BYTES, frame_and_bound_mcp_output};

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
    /// Max concurrent ready MCP `tools/call` executions within a Scoreboard DAG batch.
    pub max_concurrent_calls: usize,
    /// Whether to respect MCP server `annotations.readOnlyHint == true` for concurrent execution.
    pub trust_readonly_hint: bool,
    /// Max serialized bytes persisted inline inside `user.mcp_tool_result` before truncation/offload.
    pub max_inline_result_bytes: usize,
    /// Optional local directory where oversized MCP outputs are spilled as `mcp_out_{sha256}.json`.
    pub spill_dir: Option<PathBuf>,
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
            max_concurrent_calls: 8,
            trust_readonly_hint: true,
            max_inline_result_bytes: DEFAULT_MCP_MAX_INLINE_RESULT_BYTES,
            spill_dir: None,
        }
    }
}

pub struct McpBondWorker {
    storage: Arc<dyn StoragePort>,
    mcp_store: Arc<dyn McpBondStore>,
    transport: Arc<dyn McpTransport>,
    mcp_wake: Arc<Notify>,
    controller_wake: Arc<Notify>,
    mcp_ready_notify: Arc<Notify>,
    event_sink: Option<Arc<dyn McpEventSink>>,
    prefetch: Option<Arc<dyn PrefetchStagingPort>>,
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
        controller_wake: Arc<Notify>,
        mcp_ready_notify: Arc<Notify>,
        event_sink: Option<Arc<dyn McpEventSink>>,
        config: McpWorkerConfig,
    ) -> Self {
        Self {
            storage,
            mcp_store,
            transport,
            mcp_wake,
            controller_wake,
            mcp_ready_notify,
            event_sink,
            prefetch: None,
            config,
            ev_seq: AtomicU64::new(1),
        }
    }

    /// Attaches an optional out-of-band `PrefetchStagingPort` so `readOnlyHint` MCP calls
    /// can hit 0ms speculative drafts at matching `env_write_epoch`.
    pub fn with_prefetch_store(mut self, prefetch: Arc<dyn PrefetchStagingPort>) -> Self {
        self.prefetch = Some(prefetch);
        self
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
        let mut server_transports = BTreeMap::new();
        let mut tool_hints: BTreeMap<(String, String), ToolHintProfile> = BTreeMap::new();
        for st in &states {
            threads_seen.insert(st.thread_id.clone());
            server_transports.insert(
                st.server_name.clone(),
                stamp_authoritative_workspace(&st.transport_json, workspace_id),
            );
            if st.status == McpDiscoveryState::Pending {
                self.run_discovery_for_server(st).await;
            }
        }
        // Load frozen MCP tool annotations so `process_thread_tool_calls` respects `readOnlyHint`
        // / `destructiveHint` / `idempotentHint` even when `agent.mcp_tool_use` omitted annotations.
        if let Ok(refreshed) = self
            .mcp_store
            .list_session_mcp_states(workspace_id, session_id)
            .await
        {
            for st in &refreshed {
                if let Some(sha) = st.effective_schema_sha256()
                    && let Ok(Some(rec)) = self.mcp_store.get_tool_schema(workspace_id, sha).await
                    && let Ok(defs) = serde_json::from_str::<Vec<McpToolDefinition>>(&rec.tools_json)
                {
                    for d in defs {
                        tool_hints.insert(
                            (st.server_name.clone(), d.name.clone()),
                            d.effective_annotations(),
                        );
                    }
                }
            }
        }
        if threads_seen.is_empty() {
            threads_seen.insert("main".to_string());
        }

        // 2. Scan EventLog for undelivered `agent.mcp_tool_use` calls on each thread
        for thread_id in threads_seen {
            let key = ThreadKey::new(workspace_id, session_id, &thread_id);
            self.process_thread_tool_calls(&key, lease_generation, &server_transports, &tool_hints)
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
        let auth_transport = stamp_authoritative_workspace(&st.transport_json, &st.workspace_id);
        let max_attempts = self.config.max_list_attempts.max(1);

        for attempt in 0..max_attempts {
            match self
                .transport
                .list_tools(&st.server_name, &auth_transport)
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
                        self.controller_wake.notify_one();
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
                    self.controller_wake.notify_one();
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
                    self.controller_wake.notify_one();
                    return;
                }
            }
        }
    }

    async fn process_thread_tool_calls(
        &self,
        key: &ThreadKey,
        lease_generation: u64,
        server_transports: &BTreeMap<String, serde_json::Value>,
        tool_hints: &BTreeMap<(String, String), ToolHintProfile>,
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

        #[derive(Clone)]
        struct PendingMcpCall {
            call_id: String,
            server_name: String,
            tool_name: String,
            arguments: serde_json::Value,
            effect_class: ActionEffectClass,
        }

        let mut pending: Vec<PendingMcpCall> = Vec::new();
        let mut actions: Vec<Action> = Vec::new();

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
                .unwrap_or("")
                .to_string();
            let tool_name = ev
                .payload
                .get("tool_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let arguments = ev
                .payload
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));

            // Respect MCP `ToolAnnotations` hints (`readOnlyHint` / `destructiveHint` / `idempotentHint`)
            let explicit_hints = ev
                .payload
                .get("annotations")
                .and_then(|v| serde_json::from_value::<ToolHintProfile>(v.clone()).ok())
                .or_else(|| tool_hints.get(&(server_name.clone(), tool_name.clone())).cloned());
            let (effect_class, _scope) = classify_mcp_hints(
                &server_name,
                explicit_hints.as_ref(),
                self.config.trust_readonly_hint,
            );
            let mut action_params = serde_json::json!({
                "server_name": server_name,
                "tool_name": tool_name,
                "arguments": arguments,
            });
            if let Some(h) = &explicit_hints
                && let Ok(hv) = serde_json::to_value(h)
            {
                action_params["annotations"] = hv;
            }
            actions.push(Action {
                id: call_id.to_string(),
                kind: "mcp_call".to_string(),
                effect_class,
                estimated_cost_picodollars: 0,
                params: action_params,
            });
            pending.push(PendingMcpCall {
                call_id: call_id.to_string(),
                server_name,
                tool_name,
                arguments,
                effect_class,
            });
        }

        if pending.is_empty() {
            return;
        }

        // Build `u64` Scoreboard DAG: `readOnlyHint: true` calls run concurrently; mutating calls
        // to the same MCP server automatically serialize; Ambiguous fails closed on later mutations.
        let dag = ScoreboardDag::build(&actions);
        let max_conc = self.config.max_concurrent_calls.max(1);

        struct FinishedCall {
            index: usize,
            local_bit: u8,
            call_id: String,
            server_name: String,
            tool_name: String,
            effect_class: ActionEffectClass,
            outcome: McpCallOutcome,
        }

        for chunk in 0..dag.chunk_count {
            let mut completed_mask = 0u64;
            let mut in_flight_mask = 0u64;
            let mut aborted_mask = 0u64;
            let mut fenced_by_ambiguous_mask = 0u64;
            let mut fenced_emitted_mask = 0u64;
            let mut join_set: JoinSet<FinishedCall> = JoinSet::new();

            loop {
                // 1. Spawn all newly ready calls up to `max_conc`, claiming `session.mcp_delivered` in 1 batch CAS!
                let available_slots = max_conc.saturating_sub(join_set.len());
                if available_slots > 0 {
                    let ready = dag.ready_indices_in_chunk(
                        chunk,
                        completed_mask,
                        in_flight_mask,
                        aborted_mask,
                    );
                    let to_launch: Vec<usize> = ready.into_iter().take(available_slots).collect();
                    if !to_launch.is_empty() {
                        let now = self.now_ms();
                        let deliv_evs: Vec<NewEventInput> = to_launch
                            .iter()
                            .map(|&idx| {
                                let p = &pending[idx];
                                NewEventInput {
                                    event_id: self.next_ev_id("deliv"),
                                    event_type: "session.mcp_delivered".to_string(),
                                    dedupe_key: Some(format!("mcp_delivered:{}", p.call_id)),
                                    payload: serde_json::json!({
                                        "call_id": p.call_id,
                                        "server_name": p.server_name,
                                        "tool_name": p.tool_name,
                                        "lease_generation": lease_generation,
                                        "worker_id": self.config.owner_id
                                    }),
                                    is_user_input: false,
                                    created_at_ms: now,
                                }
                            })
                            .collect();

                        // Try 1 coalesced batch delivery claim first; fall back per-call on duplicate race.
                        let claimed_indices: Vec<usize> =
                            match self.append_events_cas(key, &deliv_evs).await {
                                Ok(committed) => {
                                    self.notify_committed(&committed).await;
                                    to_launch
                                }
                                Err(StorageError::Duplicate(_)) => {
                                    let mut ok_indices = Vec::new();
                                    for (pos, &idx) in to_launch.iter().enumerate() {
                                        match self
                                            .append_events_cas(key, std::slice::from_ref(&deliv_evs[pos]))
                                            .await
                                        {
                                            Ok(committed) => {
                                                self.notify_committed(&committed).await;
                                                ok_indices.push(idx);
                                            }
                                            Err(StorageError::Duplicate(_)) => {
                                                aborted_mask |= 1u64 << dag.nodes[idx].local_bit;
                                            }
                                            Err(_) => {
                                                aborted_mask |= 1u64 << dag.nodes[idx].local_bit;
                                            }
                                        }
                                    }
                                    ok_indices
                                }
                                Err(_) => {
                                    for &idx in &to_launch {
                                        aborted_mask |= 1u64 << dag.nodes[idx].local_bit;
                                    }
                                    Vec::new()
                                }
                            };

                        for idx in claimed_indices {
                            let local_bit = dag.nodes[idx].local_bit;
                            in_flight_mask |= 1u64 << local_bit;
                            let p = pending[idx].clone();
                            let transport = Arc::clone(&self.transport);
                            let transport_cfg = server_transports
                                .get(&p.server_name)
                                .cloned()
                                .unwrap_or_else(|| serde_json::json!({}));
                            let prefetch = self.prefetch.clone();
                            let ws_id = key.workspace_id.clone();
                            let sess_id = key.session_id.clone();
                            let route = self.config.route.clone();
                            let now_for_lookup = self.now_ms();

                            join_set.spawn(async move {
                                // Fast path: check epoch-pinned `speculative_prefetch` for read-only MCP calls!
                                if p.effect_class == ActionEffectClass::Epistemic
                                    && let Some(pf) = &prefetch
                                {
                                    let epoch = pf.current_write_epoch(&ws_id, &sess_id).await;
                                    let pf_key = SpeculativePrefetchKey::new(
                                        &ws_id,
                                        &sess_id,
                                        epoch,
                                        &route,
                                        format!("mcp::{}::{}", p.server_name, p.tool_name),
                                        &p.arguments,
                                    );
                                    if let Some(hit) = pf
                                        .wait_for_ready(
                                            &pf_key,
                                            now_for_lookup,
                                            Duration::from_millis(150),
                                        )
                                        .await
                                    {
                                        return FinishedCall {
                                            index: idx,
                                            local_bit,
                                            call_id: p.call_id,
                                            server_name: p.server_name,
                                            tool_name: p.tool_name,
                                            effect_class: p.effect_class,
                                            outcome: McpCallOutcome::Ok { output: hit },
                                        };
                                    }
                                }

                                let outcome = transport
                                    .call_tool(
                                        &p.server_name,
                                        &transport_cfg,
                                        &p.tool_name,
                                        &p.arguments,
                                    )
                                    .await;
                                FinishedCall {
                                    index: idx,
                                    local_bit,
                                    call_id: p.call_id,
                                    server_name: p.server_name,
                                    tool_name: p.tool_name,
                                    effect_class: p.effect_class,
                                    outcome,
                                }
                            });
                        }
                    }
                }

                // 2. Await first completion, then non-blockingly drain all co-finished siblings into 1 micro-batch!
                let Some(first_joined) = join_set.join_next().await else {
                    break;
                };
                let mut finished_batch: Vec<FinishedCall> = Vec::new();
                if let Ok(done) = first_joined {
                    finished_batch.push(done);
                }
                while let Some(next_joined) = join_set.try_join_next() {
                    if let Ok(done) = next_joined {
                        finished_batch.push(done);
                    }
                }
                // Deterministic canonical order within the coalesced write-back batch.
                finished_batch.sort_by_key(|f| f.index);

                let now_res = self.now_ms();
                let mut result_evs: Vec<NewEventInput> = Vec::with_capacity(finished_batch.len());

                for done in finished_batch {
                    let bit = 1u64 << done.local_bit;
                    in_flight_mask &= !bit;
                    completed_mask |= bit;

                    if done.effect_class != ActionEffectClass::Epistemic
                        && let Some(pf) = &self.prefetch
                    {
                        pf.bump_write_epoch(&key.workspace_id, &key.session_id).await;
                    }

                    let result_payload = match done.outcome {
                        McpCallOutcome::Ok { output } => {
                            let framed = frame_and_bound_mcp_output(
                                &done.server_name,
                                &done.tool_name,
                                output,
                                self.config.max_inline_result_bytes,
                                self.config.spill_dir.as_deref(),
                            );
                            serde_json::json!({
                                "call_id": done.call_id,
                                "server_name": done.server_name,
                                "tool_name": done.tool_name,
                                "status": "ok",
                                "untrusted_source": framed.untrusted_source,
                                "truncated": framed.truncated,
                                "total_bytes": framed.total_bytes,
                                "sha256": framed.sha256,
                                "spill_path": framed.spill_path,
                                "output": framed.output
                            })
                        }
                        McpCallOutcome::AuthFailed { code, message } => {
                            let _ = self
                                .mcp_store
                                .mark_needs_reprobe(key, &done.server_name, self.now_ms())
                                .await;
                            serde_json::json!({
                                "call_id": done.call_id,
                                "server_name": done.server_name,
                                "tool_name": done.tool_name,
                                "status": "error",
                                "error_code": code,
                                "error_message": message
                            })
                        }
                        McpCallOutcome::Rejected { code, message } => {
                            // Only trigger background reprobe when rejection suggests schema/endpoint
                            // drift (`-32601`, `tool_not_found`, `http_404`, `init_*`), NOT on normal
                            // application validation errors (`tool_is_error`, `-32602`, `http_429`).
                            let schema_or_endpoint_suspect = matches!(
                                code.as_str(),
                                "rpc_-32601" | "tool_not_found" | "http_404"
                            ) || code.starts_with("init_");
                            if schema_or_endpoint_suspect {
                                let _ = self
                                    .mcp_store
                                    .mark_needs_reprobe(key, &done.server_name, self.now_ms())
                                    .await;
                            }
                            serde_json::json!({
                                "call_id": done.call_id,
                                "server_name": done.server_name,
                                "tool_name": done.tool_name,
                                "status": "error",
                                "error_code": code,
                                "error_message": message
                            })
                        }
                        McpCallOutcome::Ambiguous { reason } => {
                            let _ = self
                                .mcp_store
                                .mark_needs_reprobe(key, &done.server_name, self.now_ms())
                                .await;
                            // Fail-closed: fence all dependent / subsequent mutating calls in this chunk!
                            let newly_fenced = dag.post_ambiguous_abort_mask(chunk, done.local_bit);
                            aborted_mask |= newly_fenced;
                            fenced_by_ambiguous_mask |= newly_fenced;
                            serde_json::json!({
                                "call_id": done.call_id,
                                "server_name": done.server_name,
                                "tool_name": done.tool_name,
                                "status": "ambiguous",
                                "reason": reason
                            })
                        }
                    };

                    result_evs.push(NewEventInput {
                        event_id: self.next_ev_id("res"),
                        event_type: "user.mcp_tool_result".to_string(),
                        dedupe_key: Some(format!("mcp_result:{}", done.call_id)),
                        payload: result_payload,
                        is_user_input: true,
                        created_at_ms: now_res,
                    });
                }

                // Emit fail-closed `user.mcp_tool_result` for any unlaunched calls fenced by a prior
                // Ambiguous outcome in this chunk so `open_calls_count` decrements cleanly to 0
                // (prevents thread deadlock in `waiting_tools` / Cold Hibernation!).
                let to_emit_fenced = fenced_by_ambiguous_mask
                    & !(completed_mask | in_flight_mask | fenced_emitted_mask);
                if to_emit_fenced != 0 {
                    for (idx, node) in dag.nodes.iter().enumerate() {
                        if node.chunk != chunk {
                            continue;
                        }
                        let bit = 1u64 << node.local_bit;
                        if (to_emit_fenced & bit) != 0 {
                            fenced_emitted_mask |= bit;
                            let p = &pending[idx];
                            result_evs.push(NewEventInput {
                                event_id: self.next_ev_id("fence"),
                                event_type: "user.mcp_tool_result".to_string(),
                                dedupe_key: Some(format!("mcp_result:{}", p.call_id)),
                                payload: serde_json::json!({
                                    "call_id": p.call_id,
                                    "server_name": p.server_name,
                                    "tool_name": p.tool_name,
                                    "status": "ambiguous",
                                    "fenced_by_prior_ambiguous": true,
                                    "reason": "fenced: prior MCP call in bundle settled Ambiguous"
                                }),
                                is_user_input: true,
                                created_at_ms: now_res,
                            });
                        }
                    }
                }

                // 3. Coalesced Worker write-back: 1 atomic CAS writes all `k` results and decrements
                //    `open_calls_count -= k`, closing & waking the EpisodeController when `open_calls_count == 0`!
                if !result_evs.is_empty()
                    && let Ok(committed) = self.append_events_cas(key, &result_evs).await
                {
                    self.notify_committed(&committed).await;
                    self.controller_wake.notify_one();
                }
            }
        }
    }

    async fn append_events_cas(
        &self,
        key: &ThreadKey,
        evs: &[NewEventInput],
    ) -> Result<Vec<SessionEventRecord>, StorageError> {
        for _ in 0..8 {
            let head = self.storage.read_head(key).await?;
            match self
                .storage
                .append_user_events(key, head.applied_seq, evs, self.now_ms())
                .await
            {
                Ok((_head, committed)) => return Ok(committed),
                Err(StorageError::CasConflict { .. }) => continue,
                Err(e) => return Err(e),
            }
        }
        Err(StorageError::CasConflict {
            entity: "session_events",
            detail: "mcp worker batch append exhausted CAS retries".to_string(),
        })
    }

    async fn notify_committed(&self, events: &[SessionEventRecord]) {
        if let Some(sink) = &self.event_sink {
            sink.on_events_committed(events).await;
        }
    }
}

fn stamp_authoritative_workspace(
    transport_json: &serde_json::Value,
    workspace_id: &str,
) -> serde_json::Value {
    let mut out = transport_json.clone();
    if let Some(obj) = out.as_object_mut() {
        obj.insert(
            "__workspace_id".to_string(),
            serde_json::Value::String(workspace_id.to_string()),
        );
    } else {
        out = serde_json::json!({ "__workspace_id": workspace_id });
    }
    out
}

fn sha256_hex(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    hex::encode(hasher.finalize())
}
