//! v2 Brain Execution Loop — concurrent semaphore-bounded episode dispatcher with
//! background `renew_lease` heartbeat fencing, incremental in-memory thread event cache,
//! non-blocking async tool execution, EventLog-decoupled MCP Bond integration (`tool_search`
//! + `agent.mcp_tool_use`/`user.mcp_tool_result`/`agent.mcp_tool_result`), and epoch-fenced
//! CAS #1 / CAS #4 / CAS #5 commits.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use openma_bond_mcp::McpBondStore;
use openma_core::bonds::ModelDescriptor;
use openma_core::mcp_bond::{
    DEFAULT_WARMUP_GRACE_WINDOW_MS, McpCatalogSummaryEntry, McpDiscoveryState, McpToolDefinition,
    build_compact_catalog_index, search_mcp_tools,
};
use openma_core::pomdp::{
    Belief, Budget, DeterministicShield, Episode, History, Observation, Proposal, ShieldLevel,
    ShieldVerdict,
};
use openma_core::protocol::SessionEventRecord;
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadHeadPatch, ThreadKey};
use tokio::sync::{Notify, Semaphore, watch};

use crate::doorbell::SessionDoorbell;
use crate::env_bond_local::LocalEnvironmentBond;
use crate::model_port::ModelPort;

pub struct BrainConfig {
    pub owner_id: String,
    pub workdir_root: PathBuf,
    pub lease_ttl_ms: i64,
    pub poll_interval: Duration,
    pub max_steps_per_turn: u64,
    pub max_concurrent_episodes: usize,
    pub command_timeout: Duration,
    pub mcp_warmup_grace_window: Duration,
    pub mcp_call_timeout: Duration,
}

impl Default for BrainConfig {
    fn default() -> Self {
        Self {
            owner_id: "brain_local_1".to_string(),
            workdir_root: std::env::temp_dir().join("openma-v2-sandboxes"),
            lease_ttl_ms: 30_000,
            poll_interval: Duration::from_millis(50),
            max_steps_per_turn: 8,
            max_concurrent_episodes: 32,
            command_timeout: Duration::from_secs(30),
            mcp_warmup_grace_window: Duration::from_millis(DEFAULT_WARMUP_GRACE_WINDOW_MS),
            mcp_call_timeout: Duration::from_secs(30),
        }
    }
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Default)]
struct McpEpisodeContext {
    server_tools: Vec<(String, Vec<McpToolDefinition>)>,
    compact_index: Vec<McpCatalogSummaryEntry>,
    frozen_hashes: BTreeMap<String, String>,
    availability_notices: Vec<String>,
    activated_tools: Vec<String>,
}

impl McpEpisodeContext {
    fn is_empty(&self) -> bool {
        self.compact_index.is_empty()
            && self.frozen_hashes.is_empty()
            && self.availability_notices.is_empty()
    }

    fn to_context_json(&self) -> serde_json::Value {
        serde_json::json!({
            "index": self.compact_index,
            "frozen_hashes": self.frozen_hashes,
            "availability_notices": self.availability_notices,
            "activated_tools": self.activated_tools,
        })
    }
}

pub struct BrainRunner {
    storage: Arc<dyn StoragePort>,
    doorbell: Arc<SessionDoorbell>,
    wake_notify: Arc<Notify>,
    model_port: Arc<dyn ModelPort>,
    mcp_store: Option<Arc<dyn McpBondStore>>,
    mcp_wake: Arc<Notify>,
    mcp_ready_notify: Arc<Notify>,
    config: BrainConfig,
    permits: Arc<Semaphore>,
    ev_seq: AtomicU64,
    tick_cursor: AtomicUsize,
}

impl BrainRunner {
    pub fn new(
        storage: Arc<dyn StoragePort>,
        doorbell: Arc<SessionDoorbell>,
        wake_notify: Arc<Notify>,
        model_port: Arc<dyn ModelPort>,
        config: BrainConfig,
    ) -> Self {
        let concurrency = config.max_concurrent_episodes.max(1);
        Self {
            storage,
            doorbell,
            wake_notify,
            model_port,
            mcp_store: None,
            mcp_wake: Arc::new(Notify::new()),
            mcp_ready_notify: Arc::new(Notify::new()),
            config,
            permits: Arc::new(Semaphore::new(concurrency)),
            ev_seq: AtomicU64::new(1),
            tick_cursor: AtomicUsize::new(0),
        }
    }

    /// Attaches an EventLog-decoupled `McpBondStore` + optional wake/ready `Notify` hints.
    /// `BrainRunner` NEVER calls MCP servers directly — all execution happens in the independent
    /// `McpBondWorker` component via EventLog (`agent.mcp_tool_use` -> `user.mcp_tool_result`).
    pub fn with_mcp_bond(
        mut self,
        mcp_store: Arc<dyn McpBondStore>,
        mcp_wake: Arc<Notify>,
        mcp_ready_notify: Arc<Notify>,
    ) -> Self {
        self.mcp_store = Some(mcp_store);
        self.mcp_wake = mcp_wake;
        self.mcp_ready_notify = mcp_ready_notify;
        self
    }

    fn now_ms(&self) -> i64 {
        now_ms_raw()
    }

    fn next_ev_id(&self, tag: &str) -> String {
        let n = self.ev_seq.fetch_add(1, Ordering::Relaxed);
        format!("sevt_{tag}_{}_{n}", self.now_ms())
    }

    /// Runs continuously until the cancellation future resolves.
    /// Truth lives in `session_threads.wake_at_ms`; `wake_notify` is purely a low-latency hint.
    pub async fn run_until<F: std::future::Future<Output = ()>>(self: Arc<Self>, shutdown: F) {
        tokio::pin!(shutdown);
        loop {
            let dispatched = self.tick_once().await;
            if dispatched > 0 && self.permits.available_permits() > 0 {
                continue;
            }
            tokio::select! {
                _ = &mut shutdown => break,
                _ = self.wake_notify.notified() => {}
                _ = tokio::time::sleep(self.config.poll_interval) => {}
            }
        }
    }

    /// Scans ready threads once and spawns acquired episodes concurrently up to `max_concurrent_episodes`.
    /// Returns the number of newly dispatched episodes.
    pub async fn tick_once(self: &Arc<Self>) -> usize {
        let avail = self.permits.available_permits();
        if avail == 0 {
            return 0;
        }
        let now = self.now_ms();
        let mut candidates = match self.storage.list_ready_threads(now, avail.min(32)).await {
            Ok(list) => list,
            Err(_) => return 0,
        };
        if candidates.is_empty() {
            return 0;
        }

        // Rotate candidates per replica & tick to avoid multi-replica CAS #1 stampedes on row #0.
        let owner_salt: usize = self
            .config
            .owner_id
            .bytes()
            .fold(0usize, |acc, b| acc.wrapping_mul(31).wrapping_add(b as usize));
        let offset = (owner_salt.wrapping_add(self.tick_cursor.fetch_add(1, Ordering::Relaxed)))
            % candidates.len();
        candidates.rotate_left(offset);

        let mut dispatched = 0;
        for (key, head, expected_epoch) in candidates {
            let Ok(permit) = Arc::clone(&self.permits).try_acquire_owned() else {
                break;
            };
            let lease = match self
                .storage
                .acquire_lease(
                    &key,
                    expected_epoch,
                    &self.config.owner_id,
                    now,
                    self.config.lease_ttl_ms,
                )
                .await
            {
                Ok(l) => l,
                Err(_) => {
                    drop(permit);
                    continue; // Lost CAS race to another runner
                }
            };

            let runner = Arc::clone(self);
            tokio::spawn(async move {
                runner
                    .execute_claimed_episode(
                        &key,
                        head.base_seq,
                        head.applied_seq,
                        head.last_input_seq,
                        lease.epoch,
                    )
                    .await;
                drop(permit);
                runner.wake_notify.notify_one();
            });
            dispatched += 1;
        }
        dispatched
    }

    async fn load_mcp_context(&self, key: &ThreadKey) -> McpEpisodeContext {
        let Some(mcp_store) = &self.mcp_store else {
            return McpEpisodeContext::default();
        };
        let Ok(mut states) = mcp_store.list_thread_mcp_states(key).await else {
            return McpEpisodeContext::default();
        };
        if states.is_empty() {
            return McpEpisodeContext::default();
        }

        // 1. Trigger non-blocking reprobe for degraded/cooldown-expired servers while keeping frozen prefix
        let now = self.now_ms();
        let mut armed_reprobe = false;
        for st in &states {
            if st.needs_reprobe && !st.should_skip_probe(now) && st.status != McpDiscoveryState::Pending {
                if mcp_store
                    .enqueue_reprobe(key, "cloud", &st.server_name, now)
                    .await
                    .is_ok()
                {
                    armed_reprobe = true;
                }
            }
        }
        if armed_reprobe {
            self.mcp_wake.notify_one();
            if let Ok(refreshed) = mcp_store.list_thread_mcp_states(key).await {
                states = refreshed;
            }
        }

        // 2. ADR 0091: first-turn 3s warmup grace window for any `Pending` discovery
        let deadline = Instant::now() + self.config.mcp_warmup_grace_window;
        while states.iter().any(|s| s.status == McpDiscoveryState::Pending) {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let wait = remaining.min(Duration::from_millis(25));
            tokio::select! {
                _ = self.mcp_ready_notify.notified() => {}
                _ = tokio::time::sleep(wait) => {}
            }
            if let Ok(refreshed) = mcp_store.list_thread_mcp_states(key).await {
                states = refreshed;
            } else {
                break;
            }
        }

        // 3. Batch-load content-addressed `mcp_tool_schemas` by `frozen_schema_sha256` (Prompt Cache safe!)
        let mut ctx = McpEpisodeContext::default();
        for st in states {
            if let Some(sha) = st.effective_schema_sha256() {
                ctx.frozen_hashes
                    .insert(st.server_name.clone(), sha.to_string());
                if let Ok(Some(schema_rec)) = mcp_store.get_tool_schema(&key.workspace_id, sha).await
                    && let Ok(defs) =
                        serde_json::from_str::<Vec<McpToolDefinition>>(&schema_rec.tools_json)
                {
                    ctx.server_tools.push((st.server_name.clone(), defs));
                }
            }
            match st.status {
                McpDiscoveryState::Ready => {}
                McpDiscoveryState::Pending => {
                    ctx.availability_notices.push(format!(
                        "[mcp:{} discovery warmup still pending after grace window]",
                        st.server_name
                    ));
                }
                McpDiscoveryState::ConnectionFailed => {
                    ctx.availability_notices.push(format!(
                        "[mcp:{} temporarily unreachable ({}); frozen schema prefix preserved]",
                        st.server_name,
                        st.error_message.as_deref().unwrap_or("connection_failed")
                    ));
                }
                McpDiscoveryState::AuthFailed => {
                    ctx.availability_notices.push(format!(
                        "[mcp:{} authentication failed ({}); refresh credentials]",
                        st.server_name,
                        st.error_message.as_deref().unwrap_or("auth_failed")
                    ));
                }
                McpDiscoveryState::Uninitialized => {}
            }
        }
        ctx.compact_index = build_compact_catalog_index(&ctx.server_tools);
        ctx
    }

    async fn wait_for_mcp_tool_result(
        &self,
        key: &ThreadKey,
        call_id: &str,
        after_seq: u64,
        mut doorbell_rx: tokio::sync::broadcast::Receiver<SessionEventRecord>,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> Result<Option<SessionEventRecord>, ()> {
        let deadline = Instant::now() + self.config.mcp_call_timeout;
        loop {
            // Check authoritative EventLog first (covers both multi-process workers and race-free recovery)
            if let Ok(evs) = self.storage.list_thread_events(key, after_seq).await {
                if let Some(found) = evs.into_iter().find(|e| {
                    e.event_type == "user.mcp_tool_result"
                        && e.payload.get("call_id").and_then(|v| v.as_str()) == Some(call_id)
                }) {
                    return Ok(Some(found));
                }
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(None);
            };
            let poll_wait = remaining.min(Duration::from_millis(25));
            tokio::select! {
                _ = wait_lease_lost(lease_lost_rx) => return Err(()),
                res = doorbell_rx.recv() => {
                    if let Ok(ev) = res
                        && ev.thread_id == key.thread_id
                        && ev.event_type == "user.mcp_tool_result"
                        && ev.payload.get("call_id").and_then(|v| v.as_str()) == Some(call_id)
                    {
                        return Ok(Some(ev));
                    }
                }
                _ = tokio::time::sleep(poll_wait) => {}
            }
        }
    }

    async fn execute_claimed_episode(
        &self,
        key: &ThreadKey,
        base_seq: u64,
        mut applied_seq: u64,
        mut consumed_input_seq: u64,
        epoch: u64,
    ) {
        let turn_id = format!("turn_{epoch}_{}", self.now_ms());

        // Start background `renew_lease` heartbeat task guarded by RAII `AbortOnDrop`.
        let (lease_lost_tx, mut lease_lost_rx) = watch::channel(false);
        let heartbeat_storage = self.storage.clone();
        let heartbeat_key = key.clone();
        let heartbeat_owner = self.config.owner_id.clone();
        let heartbeat_ttl = self.config.lease_ttl_ms;
        let heartbeat_interval =
            Duration::from_millis(((heartbeat_ttl / 3).clamp(100, 10_000)) as u64);
        let _heartbeat_guard = AbortOnDrop(tokio::spawn(async move {
            loop {
                tokio::time::sleep(heartbeat_interval).await;
                let now = now_ms_raw();
                match heartbeat_storage
                    .renew_lease(&heartbeat_key, epoch, &heartbeat_owner, now, heartbeat_ttl)
                    .await
                {
                    Ok(_) => {}
                    Err(StorageError::LeaseFenceRejected { .. }) => {
                        let _ = lease_lost_tx.send(true);
                        break;
                    }
                    Err(_) => {}
                }
            }
        }));

        // Resolve Session & Agent `pi`-style `(provider, model)` descriptor
        let descriptor = match self
            .storage
            .get_session(&key.workspace_id, &key.session_id)
            .await
            .ok()
            .flatten()
        {
            Some(sess) => match self
                .storage
                .get_agent(&key.workspace_id, &sess.agent_id)
                .await
                .ok()
                .flatten()
            {
                Some(agent) => ModelDescriptor {
                    provider: agent.provider,
                    model: agent.model,
                    provider_config_id: None,
                },
                None => ModelDescriptor {
                    provider: "local-demo".to_string(),
                    model: "local-demo-v2".to_string(),
                    provider_config_id: None,
                },
            },
            None => return,
        };

        // Refresh head under our newly acquired lease in case a steering message arrived right before acquire_lease.
        if let Ok(fresh) = self.storage.read_head(key).await {
            applied_seq = fresh.applied_seq;
        }

        // Load thread event window ONCE from `base_seq` and maintain incrementally in memory (O(K), not O(K^2)).
        let mut cached_events = self
            .storage
            .list_thread_events(key, base_seq)
            .await
            .unwrap_or_default();

        // 1. Emit `session.status_running` via epoch-fenced CAS #4
        let now = self.now_ms();
        let running_ev = NewEventInput {
            event_id: self.next_ev_id("run"),
            event_type: "session.status_running".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "provider": descriptor.provider,
                "model": descriptor.model
            }),
            is_user_input: false,
            created_at_ms: now,
        };
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                &mut applied_seq,
                &mut cached_events,
                &[running_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id.clone()),
                    now_ms: now,
                },
            )
            .await
            .is_err()
        {
            return;
        }

        // Load frozen MCP catalog context (0ms when Ready; up to 3s grace window when Pending)
        let mut mcp_ctx = self.load_mcp_context(key).await;

        // 2. Provision & Claim Rust Native Local Environment Bond (verified by ILVM RV)
        let sandbox_dir = self
            .config
            .workdir_root
            .join(format!("{}_{}", key.session_id, key.thread_id));
        let mut env_bond = match LocalEnvironmentBond::provision_and_claim(sandbox_dir) {
            Ok(b) => b,
            Err(err) => {
                self.emit_terminal_error(key, &mut applied_seq, consumed_input_seq, epoch, &err)
                    .await;
                return;
            }
        };

        // 3. Drive Shielded POMDP Episode step-by-step
        let shield = DeterministicShield;
        let mut episode = Episode::new(
            turn_id.clone(),
            epoch,
            ShieldLevel::Standard,
            Budget::new(self.config.max_steps_per_turn, 1_000_000),
        );
        let mut history = History::new(&key.thread_id);

        for step_index in 0..(self.config.max_steps_per_turn as usize) {
            if episode.terminal || *lease_lost_rx.borrow() {
                break;
            }
            let belief = project_belief(&key.thread_id, &cached_events, &episode, &mcp_ctx);

            let turn_out = tokio::select! {
                res = self.model_port.select_next(&descriptor, &belief, step_index) => match res {
                    Ok(out) => out,
                    Err(err) => {
                        let _ = env_bond.release_and_tombstone();
                        self.emit_terminal_error(key, &mut applied_seq, consumed_input_seq, epoch, &err)
                            .await;
                        return;
                    }
                },
                _ = wait_lease_lost(&mut lease_lost_rx) => {
                    let _ = env_bond.release_and_tombstone();
                    return;
                }
            };

            match shield.admit(&episode, turn_out.proposal) {
                ShieldVerdict::Admit(Proposal::InvokeAction(action))
                    if action.kind == "tool_search" =>
                {
                    // Progressive Disclosure `tool_search`: pure Epistemic search over frozen MCP schemas
                    let query = action
                        .params
                        .get("query")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let limit = action
                        .params
                        .get("limit")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(5) as usize;
                    let matches = search_mcp_tools(&mcp_ctx.server_tools, query, limit);
                    let mut unlocked = Vec::with_capacity(matches.len());
                    for (srv, def) in matches {
                        let fq = format!("{srv}::{}", def.name);
                        if !mcp_ctx.activated_tools.iter().any(|x| x == &fq) {
                            mcp_ctx.activated_tools.push(fq);
                        }
                        unlocked.push(serde_json::json!({
                            "server_name": srv,
                            "tool": def
                        }));
                    }
                    let obs = Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({
                            "query": query,
                            "matches": unlocked,
                            "activated_tools": mcp_ctx.activated_tools
                        }),
                        cost_picodollars: 0,
                    };
                    let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
                    let action_clone = action.clone();
                    let _ = shield.commit_observation(&mut episode, &mut history, action, obs);

                    let t_now = self.now_ms();
                    let batch = vec![
                        NewEventInput {
                            event_id: self.next_ev_id("tu"),
                            event_type: "agent.tool_use".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "call_id": action_clone.id,
                                "name": "tool_search",
                                "effect_class": action_clone.effect_class,
                                "input": action_clone.params
                            }),
                            is_user_input: false,
                            created_at_ms: t_now,
                        },
                        NewEventInput {
                            event_id: self.next_ev_id("tr"),
                            event_type: "agent.tool_result".to_string(),
                            dedupe_key: Some(format!("res:{}", action_clone.id)),
                            payload: serde_json::json!({
                                "call_id": action_clone.id,
                                "name": "tool_search",
                                "observation": obs_json
                            }),
                            is_user_input: false,
                            created_at_ms: t_now + 1,
                        },
                    ];
                    if self
                        .commit_with_steering_refresh(
                            key,
                            epoch,
                            &mut applied_seq,
                            &mut cached_events,
                            &batch,
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + 2),
                                next_consumed_input_seq: Some(consumed_input_seq),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(turn_id.clone()),
                                now_ms: t_now + 1,
                            },
                        )
                        .await
                        .is_err()
                    {
                        let _ = env_bond.release_and_tombstone();
                        return;
                    }
                }
                ShieldVerdict::Admit(Proposal::InvokeAction(action))
                    if action.kind == "mcp_call" =>
                {
                    // EventLog-decoupled MCP call: Brain emits `agent.mcp_tool_use`, wakes independent
                    // `McpBondWorker` via `mcp_leases.pending_demand`, awaits `user.mcp_tool_result`
                    // on EventLog, and emits `agent.mcp_tool_result` (zero direct MCP calls in Brain!).
                    let server_name = action
                        .params
                        .get("server_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let tool_name = action
                        .params
                        .get("tool_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let route = action
                        .params
                        .get("route")
                        .and_then(|v| v.as_str())
                        .unwrap_or("cloud")
                        .to_string();
                    let arguments = action
                        .params
                        .get("arguments")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({}));

                    // Subscribe BEFORE emitting `agent.mcp_tool_use` so zero doorbell events race
                    let doorbell_rx = self
                        .doorbell
                        .subscribe(&key.workspace_id, &key.session_id)
                        .await;
                    let t_call = self.now_ms();
                    let use_ev = NewEventInput {
                        event_id: self.next_ev_id("mcp_use"),
                        event_type: "agent.mcp_tool_use".to_string(),
                        dedupe_key: None,
                        payload: serde_json::json!({
                            "call_id": action.id,
                            "server_name": server_name,
                            "tool_name": tool_name,
                            "route": route,
                            "arguments": arguments,
                            "effect_class": action.effect_class
                        }),
                        is_user_input: false,
                        created_at_ms: t_call,
                    };
                    if self
                        .commit_with_steering_refresh(
                            key,
                            epoch,
                            &mut applied_seq,
                            &mut cached_events,
                            &[use_ev],
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: None,
                                next_consumed_input_seq: Some(consumed_input_seq),
                                next_phase: "waiting_tools".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 1,
                                next_active_turn_id: Some(turn_id.clone()),
                                now_ms: t_call,
                            },
                        )
                        .await
                        .is_err()
                    {
                        let _ = env_bond.release_and_tombstone();
                        return;
                    }
                    let wait_after_seq = applied_seq;

                    // Signal independent MCP Bond Worker via `mcp_leases.pending_demand` + doorbell hint
                    if let Some(mcp_store) = &self.mcp_store {
                        let _ = mcp_store
                            .bump_call_demand(&key.workspace_id, &key.session_id, &route, t_call)
                            .await;
                        self.mcp_wake.notify_one();
                    }

                    let wait_res = self
                        .wait_for_mcp_tool_result(
                            key,
                            &action.id,
                            wait_after_seq,
                            doorbell_rx,
                            &mut lease_lost_rx,
                        )
                        .await;
                    let Ok(opt_result_ev) = wait_res else {
                        let _ = env_bond.release_and_tombstone();
                        return;
                    };

                    // Sync EventLog delta (`session.mcp_delivered` + `user.mcp_tool_result`) into cache
                    if let Ok(fresh) = self.storage.read_head(key).await {
                        if let Ok(delta) = self.storage.list_thread_events(key, applied_seq).await {
                            for ev in delta {
                                if ev.thread_seq > cached_events.last().map_or(0, |e| e.thread_seq) {
                                    cached_events.push(ev);
                                }
                            }
                        }
                        applied_seq = fresh.applied_seq;
                    }

                    let obs = match opt_result_ev {
                        Some(res_ev) => {
                            consumed_input_seq = consumed_input_seq.max(res_ev.thread_seq);
                            if res_ev.payload.get("status").and_then(|v| v.as_str())
                                == Some("ambiguous")
                            {
                                Observation::Ambiguous {
                                    action_id: action.id.clone(),
                                    reason: res_ev
                                        .payload
                                        .get("reason")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("mcp call ambiguous")
                                        .to_string(),
                                }
                            } else {
                                Observation::Deterministic {
                                    action_id: action.id.clone(),
                                    payload: res_ev.payload,
                                    cost_picodollars: 0,
                                }
                            }
                        }
                        None => Observation::Ambiguous {
                            action_id: action.id.clone(),
                            reason: format!(
                                "timed out waiting for user.mcp_tool_result after {}ms",
                                self.config.mcp_call_timeout.as_millis()
                            ),
                        },
                    };

                    let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
                    let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
                    let action_clone = action.clone();
                    let _ = shield.commit_observation(&mut episode, &mut history, action, obs);

                    let t_res = self.now_ms();
                    let agent_res_ev = NewEventInput {
                        event_id: self.next_ev_id("mcp_res"),
                        event_type: "agent.mcp_tool_result".to_string(),
                        dedupe_key: Some(format!("agent_mcp_res:{}", action_clone.id)),
                        payload: serde_json::json!({
                            "call_id": action_clone.id,
                            "server_name": server_name,
                            "tool_name": tool_name,
                            "observation": obs_json
                        }),
                        is_user_input: false,
                        created_at_ms: t_res,
                    };
                    if self
                        .commit_with_steering_refresh(
                            key,
                            epoch,
                            &mut applied_seq,
                            &mut cached_events,
                            &[agent_res_ev],
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + 1),
                                next_consumed_input_seq: Some(consumed_input_seq),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(turn_id.clone()),
                                now_ms: t_res,
                            },
                        )
                        .await
                        .is_err()
                    {
                        let _ = env_bond.release_and_tombstone();
                        return;
                    }

                    if is_ambiguous {
                        episode.terminal = true;
                        break;
                    }
                }
                ShieldVerdict::Admit(Proposal::InvokeAction(action)) => {
                    let obs = tokio::select! {
                        obs = env_bond.step_async(&action, self.config.command_timeout) => obs,
                        _ = wait_lease_lost(&mut lease_lost_rx) => {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                    };
                    let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
                    let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
                    let action_clone = action.clone();
                    let _ = shield.commit_observation(&mut episode, &mut history, action, obs);

                    let t_now = self.now_ms();
                    let batch = vec![
                        NewEventInput {
                            event_id: self.next_ev_id("tu"),
                            event_type: "agent.tool_use".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "call_id": action_clone.id,
                                "name": action_clone.kind,
                                "effect_class": action_clone.effect_class,
                                "input": action_clone.params,
                                "env_lease_epoch": env_bond.lease_epoch()
                            }),
                            is_user_input: false,
                            created_at_ms: t_now,
                        },
                        NewEventInput {
                            event_id: self.next_ev_id("tr"),
                            event_type: "agent.tool_result".to_string(),
                            dedupe_key: Some(format!("res:{}", action_clone.id)),
                            payload: serde_json::json!({
                                "call_id": action_clone.id,
                                "name": action_clone.kind,
                                "observation": obs_json
                            }),
                            is_user_input: false,
                            created_at_ms: t_now + 1,
                        },
                    ];

                    if self
                        .commit_with_steering_refresh(
                            key,
                            epoch,
                            &mut applied_seq,
                            &mut cached_events,
                            &batch,
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + 2),
                                next_consumed_input_seq: Some(consumed_input_seq),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(turn_id.clone()),
                                now_ms: t_now + 1,
                            },
                        )
                        .await
                        .is_err()
                    {
                        let _ = env_bond.release_and_tombstone();
                        return;
                    }

                    if is_ambiguous {
                        episode.terminal = true;
                        break;
                    }
                }
                ShieldVerdict::Admit(Proposal::Terminate { output }) => {
                    let t_now = self.now_ms();
                    let msg_ev = NewEventInput {
                        event_id: self.next_ev_id("msg"),
                        event_type: "agent.message".to_string(),
                        dedupe_key: None,
                        payload: serde_json::json!({
                            "content": output,
                            "sandbox_root": env_bond.root().display().to_string(),
                            "env_lease_epoch": env_bond.lease_epoch(),
                            "budget_spent_steps": episode.budget.spent_steps
                        }),
                        is_user_input: false,
                        created_at_ms: t_now,
                    };
                    let _ = self
                        .commit_with_steering_refresh(
                            key,
                            epoch,
                            &mut applied_seq,
                            &mut cached_events,
                            &[msg_ev],
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + 1),
                                next_consumed_input_seq: Some(consumed_input_seq),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(turn_id.clone()),
                                now_ms: t_now,
                            },
                        )
                        .await;
                    episode.terminal = true;
                    break;
                }
                ShieldVerdict::Deny(violation) => {
                    let _ = env_bond.release_and_tombstone();
                    self.emit_terminal_error(
                        key,
                        &mut applied_seq,
                        consumed_input_seq,
                        epoch,
                        &violation.to_string(),
                    )
                    .await;
                    return;
                }
                ShieldVerdict::Suspend(_) | ShieldVerdict::Admit(_) => {
                    episode.terminal = true;
                    break;
                }
            }
        }

        if *lease_lost_rx.borrow() {
            let _ = env_bond.release_and_tombstone();
            return;
        }

        // 4. Release & Tombstone Environment Bond (verified via ILVM), emit idle, settle via CAS #5
        let _ = env_bond.release_and_tombstone();
        let t_idle = self.now_ms();
        let idle_ev = NewEventInput {
            event_id: self.next_ev_id("idle"),
            event_type: "session.status_idle".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "env_state": format!("{:?}", env_bond.lease_state().instance_state)
            }),
            is_user_input: false,
            created_at_ms: t_idle,
        };
        let _ = self
            .commit_with_steering_refresh(
                key,
                epoch,
                &mut applied_seq,
                &mut cached_events,
                &[idle_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + 1),
                    next_consumed_input_seq: Some(consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id.clone()),
                    now_ms: t_idle,
                },
            )
            .await;
        for _ in 0..3 {
            match self
                .storage
                .settle_thread(
                    key,
                    &self.config.owner_id,
                    epoch,
                    applied_seq,
                    consumed_input_seq,
                    t_idle + 1,
                )
                .await
            {
                Ok(_) => break,
                Err(StorageError::CasConflict { .. }) => {
                    if let Ok(fresh) = self.storage.read_head(key).await {
                        applied_seq = fresh.applied_seq;
                    } else {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }

    /// Epoch-fenced runner commit that tolerates concurrent `user.*` steering appends (`CasConflict`)
    /// by refreshing `applied_seq` and pulling newly appended events into `cached_events`,
    /// while immediately failing closed on `LeaseFenceRejected`.
    async fn commit_with_steering_refresh<F>(
        &self,
        key: &ThreadKey,
        epoch: u64,
        applied_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        events: &[NewEventInput],
        build_patch: F,
    ) -> Result<(), StorageError>
    where
        F: Fn(u64) -> ThreadHeadPatch,
    {
        for _ in 0..3 {
            let patch = build_patch(*applied_seq);
            match self
                .storage
                .commit_runner_events(key, &self.config.owner_id, epoch, events, &patch)
                .await
            {
                Ok((next_head, committed)) => {
                    *applied_seq = next_head.applied_seq;
                    cached_events.extend(committed.iter().cloned());
                    self.doorbell.publish(&committed).await;
                    return Ok(());
                }
                Err(StorageError::CasConflict { .. }) => {
                    let prev = *applied_seq;
                    let fresh = self.storage.read_head(key).await?;
                    if let Ok(delta) = self.storage.list_thread_events(key, prev).await {
                        for ev in delta {
                            if ev.thread_seq > cached_events.last().map_or(0, |e| e.thread_seq) {
                                cached_events.push(ev);
                            }
                        }
                    }
                    *applied_seq = fresh.applied_seq;
                }
                Err(err) => return Err(err),
            }
        }
        Err(StorageError::CasConflict {
            entity: "session_threads",
            detail: "runner commit exhausted steering CAS retries".to_string(),
        })
    }

    async fn emit_terminal_error(
        &self,
        key: &ThreadKey,
        applied_seq: &mut u64,
        consumed_input_seq: u64,
        epoch: u64,
        message: &str,
    ) {
        let now = self.now_ms();
        let err_ev = NewEventInput {
            event_id: self.next_ev_id("err"),
            event_type: "session.error".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({ "message": message }),
            is_user_input: false,
            created_at_ms: now,
        };
        if let Ok((next_head, committed)) = self
            .storage
            .commit_runner_events(
                key,
                &self.config.owner_id,
                epoch,
                &[err_ev],
                &ThreadHeadPatch {
                    expected_applied_seq: *applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(*applied_seq + 1),
                    next_consumed_input_seq: Some(consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: None,
                    now_ms: now,
                },
            )
            .await
        {
            *applied_seq = next_head.applied_seq;
            self.doorbell.publish(&committed).await;
        }
        let _ = self
            .storage
            .settle_thread(
                key,
                &self.config.owner_id,
                epoch,
                *applied_seq,
                consumed_input_seq,
                now + 1,
            )
            .await;
    }
}

fn now_ms_raw() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

async fn wait_lease_lost(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
    std::future::pending::<()>().await;
}

fn project_belief(
    thread_id: &str,
    events: &[SessionEventRecord],
    episode: &Episode,
    mcp_ctx: &McpEpisodeContext,
) -> Belief {
    let last_user_prompt = events
        .iter()
        .rev()
        .find(|e| e.event_type == "user.message")
        .and_then(|e| e.payload.get("text").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let last_observation = events
        .iter()
        .rev()
        .find(|e| e.event_type == "agent.tool_result" || e.event_type == "agent.mcp_tool_result")
        .map(|e| e.payload.clone())
        .unwrap_or(serde_json::Value::Null);
    let compact_events: Vec<serde_json::Value> = events
        .iter()
        .map(|e| {
            serde_json::json!({
                "seq": e.thread_seq,
                "type": e.event_type,
                "payload": e.payload
            })
        })
        .collect();

    let mut projected = serde_json::json!({
        "last_user_prompt": last_user_prompt,
        "last_observation": last_observation,
        "events": compact_events
    });
    if !mcp_ctx.is_empty() {
        projected["mcp_catalog"] = mcp_ctx.to_context_json();
    }

    Belief {
        thread_id: thread_id.to_string(),
        history_watermark: events.last().map_or(0, |e| e.thread_seq),
        active_options: Vec::new(),
        ambiguous_unreconciled: episode.ambiguous_action_id.is_some(),
        projected_context: projected,
        remaining_budget: episode.budget,
    }
}
