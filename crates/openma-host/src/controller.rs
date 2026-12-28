//! v2 Closed-Loop `EpisodeController` — Ring 3 runtime shell driving the 100% stateless `openma_core::pomdp`
//! reducer (`reconstruct_episode` + `reduce_stateless_step`) with:
//! - Concurrent semaphore-bounded episode dispatch + background `renew_lease` heartbeat
//! - Short in-memory Hot Wait (`hot_wait_window`) for fast tools (<ms latency via Doorbell)
//! - Graceful Cold Hibernation (`park_thread_for_calls` -> `RequiresAction`, releasing lease & RAM)
//!   for slow external tools (`mcp_call` / `custom_tool` / `server_tool` / durable `code_mode`)
//! - Stateless cross-node / cross-epoch resume reconstructing `Episode` & `History` purely from EventLog

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use openma_core::bonds::ModelDescriptor;
use openma_core::metering::{
    MemoryAuditOp, estimate_turn_cost_picodollars, normalize_memory_path, verify_memory_audit_rv,
};
use openma_core::pomdp::{
    Action, ActionEffectClass, ActiveOutcomeSpec, Belief, Budget, COMPACTION_DRAFT_KV_NAMESPACE,
    CompactionCheckpoint, CompactionCutDecision, CompactionDraft, CompactionMode, CompactionPolicy,
    DEFAULT_OUTCOME_GRADER_MAX_STEPS, DelegationConfig, DelegationTarget, Episode,
    GENERAL_SUBAGENT_AGENT_ID, History, OUTCOME_GRADER_AGENT_ID, OUTCOME_GRADER_AGENT_NAME,
    Observation, OutcomeEvidenceCompleteness, OutcomeEvidenceEntry, OutcomeEvidenceKind,
    OutcomeResultKind, OutcomeRubric, OutcomeUsageSummary, OutcomeVerdict, Priors,
    SUBMIT_OUTCOME_VERDICT_TOOL_NAME, ScoreboardDag, ShieldLevel, SpeculativePrefetchKey,
    StatelessTransition, VERIFY_COMMAND_TOOL_NAME, admit_subagent_delegation,
    build_deterministic_compaction_summary, build_outcome_grader_prompt, compaction_draft_kv_key,
    decide_compaction_cutover, estimate_window_chars, extract_active_outcome_from_events,
    extract_latest_compaction_checkpoint, finalize_grader_verdict, find_safe_compaction_cut_seq,
    has_unreconciled_ambiguous_in_events, infer_action_scope, is_delegation_action_kind,
    micro_compact_events, outcome_grader_tool_schemas, parse_shield_level, reconstruct_episode,
    reconstruct_episode_with_checkpoint, reduce_stateless_step, shield_level_label,
    slice_events_for_active_window, verify_compaction_cutover_rv, verify_outcome_evaluation_rv,
};
use openma_core::protocol::{SessionEventRecord, SessionThreadHead, UsageEventRecord};
use sha2::{Digest, Sha256};
use openma_storage::prefetch::{
    DEFAULT_PREFETCH_TTL_MS, InMemoryPrefetchStore, PrefetchStagingPort,
};
use openma_storage::{
    BlobStorePort, EventLogTieringService, ImmutableManifestCache, NewEventInput, OffloadOutcome,
    StorageError, StoragePort, ThreadHeadPatch, ThreadKey,
};
use tokio::sync::{Notify, Semaphore, watch};
use tokio::task::JoinSet;

use crate::doorbell::{
    CmaDeltaStreamKind, DoorbellFrame, EphemeralPreviewFrame, SessionDoorbell,
};
use crate::model_port::{ModelDelta, ModelPort};
use crate::ports::{EnvironmentBondFactory, EnvironmentSession, McpBondPort, McpCatalogSnapshot};

/// Pluggable summarizer used by both `SyncOnly` (inline at `hard_context_chars`) and
/// `HybridAsync` (background draft precomputation into `kv_entries` at `soft_context_chars`).
#[async_trait]
pub trait CompactionSummarizer: Send + Sync {
    async fn summarize(
        &self,
        slice: &[SessionEventRecord],
        prior_summary: Option<&str>,
    ) -> Result<String, String>;
}

/// Zero-cost deterministic summarizer (`build_deterministic_compaction_summary`).
#[derive(Debug, Default)]
pub struct DeterministicCompactionSummarizer;

#[async_trait]
impl CompactionSummarizer for DeterministicCompactionSummarizer {
    async fn summarize(
        &self,
        slice: &[SessionEventRecord],
        prior_summary: Option<&str>,
    ) -> Result<String, String> {
        Ok(build_deterministic_compaction_summary(slice, prior_summary))
    }
}

pub struct ControllerConfig {
    pub owner_id: String,
    pub lease_ttl_ms: i64,
    pub poll_interval: Duration,
    pub max_steps_per_turn: u64,
    pub max_concurrent_episodes: usize,
    /// Maximum concurrent ready actions within a single turn's `ScoreboardDag`.
    pub max_tool_concurrency: usize,
    /// Enables SSE-streaming prefix `Epistemic` speculative prefetch (`INV-S9`).
    pub enable_speculative_prefetch: bool,
    pub command_timeout: Duration,
    pub mcp_warmup_grace_window: Duration,
    /// Duration the resident controller shell stays warm in RAM awaiting fast external tool results
    /// before gracefully parking into Cold Hibernation (`RequiresAction`, lease released).
    pub hot_wait_window: Duration,
    /// Dual-mode thread compaction policy (`CompactionMode::SyncOnly` default; `Disabled` or
    /// opt-in `HybridAsync` configurable per host or per session via `session.config.compaction`).
    pub compaction: CompactionPolicy,
    /// When a shared `BlobStorePort` is attached to `EpisodeController`, automatically offload
    /// settled compacted prefixes `(archived_seq, base_seq]` to cold storage right after
    /// `commit_compaction_cutover` succeeds (default `true`, env `OPENMA_AUTO_OFFLOAD_ON_COMPACTION`).
    pub auto_offload_on_compaction: bool,
    /// Optional automatic Dormant Full Cold Freeze idle threshold (`OPENMA_DORMANT_FREEZE_AFTER_MS`).
    /// When set and a `BlobStorePort` is attached, quiescent idle threads older than this threshold
    /// are periodically frozen to 0 hot SQL rows.
    pub dormant_freeze_after: Option<Duration>,
    /// Optional Northbound OSS-First Zstd Claim-Check byte threshold (`OPENMA_CLAIM_CHECK_BYTES`).
    /// Active ONLY when a `BlobStorePort` is attached (`with_blob_store`); defaults to 8 KiB when
    /// attached, `None` when OSS is unconfigured or explicitly disabled (`0`).
    pub claim_check_threshold_bytes: Option<usize>,
}

/// Default in-memory hot-wait duration for resident `openma-host` controllers before
/// gracefully parking into Cold Hibernation (`RequiresAction`, lease released).
/// Strictly a Ring 3 runtime resource-budget knob (never stored in `session.config`).
pub const DEFAULT_HOT_WAIT_MS: u64 = 30_000;

impl Default for ControllerConfig {
    fn default() -> Self {
        Self {
            owner_id: "controller_local_1".to_string(),
            lease_ttl_ms: 30_000,
            poll_interval: Duration::from_millis(50),
            max_steps_per_turn: 8,
            max_concurrent_episodes: 32,
            max_tool_concurrency: 8,
            enable_speculative_prefetch: true,
            command_timeout: Duration::from_secs(30),
            mcp_warmup_grace_window: Duration::from_millis(3_000),
            hot_wait_window: Duration::from_millis(DEFAULT_HOT_WAIT_MS),
            compaction: CompactionPolicy::default(),
            auto_offload_on_compaction: true,
            dormant_freeze_after: None,
            claim_check_threshold_bytes: None,
        }
    }
}

impl ControllerConfig {
    /// Builds runtime controller tuning strictly from host environment variables
    /// (`OPENMA_HOT_WAIT_MS`, `OPENMA_COMMAND_TIMEOUT_MS`, `OPENMA_LEASE_TTL_MS`,
    /// `OPENMA_MAX_CONCURRENT_EPISODES`, `OPENMA_MAX_TOOL_CONCURRENCY`).
    /// Setting `OPENMA_HOT_WAIT_MS=0` disables in-memory hot wait and parks immediately.
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Ok(raw) = std::env::var("OPENMA_HOT_WAIT_MS")
            && let Ok(ms) = raw.trim().parse::<u64>()
        {
            cfg.hot_wait_window = Duration::from_millis(ms);
        }
        if let Ok(raw) = std::env::var("OPENMA_COMMAND_TIMEOUT_MS")
            && let Ok(ms) = raw.trim().parse::<u64>()
            && ms > 0
        {
            cfg.command_timeout = Duration::from_millis(ms);
        }
        if let Ok(raw) = std::env::var("OPENMA_LEASE_TTL_MS")
            && let Ok(ms) = raw.trim().parse::<i64>()
            && ms >= 5_000
        {
            cfg.lease_ttl_ms = ms;
        }
        if let Ok(raw) = std::env::var("OPENMA_MAX_CONCURRENT_EPISODES")
            && let Ok(n) = raw.trim().parse::<usize>()
            && n > 0
        {
            cfg.max_concurrent_episodes = n;
        }
        if let Ok(raw) = std::env::var("OPENMA_MAX_TOOL_CONCURRENCY")
            && let Ok(n) = raw.trim().parse::<usize>()
            && n > 0
        {
            cfg.max_tool_concurrency = n;
        }
        if let Ok(raw) = std::env::var("OPENMA_AUTO_OFFLOAD_ON_COMPACTION") {
            let norm = raw.trim().to_ascii_lowercase();
            cfg.auto_offload_on_compaction = !matches!(norm.as_str(), "0" | "false" | "no" | "off");
        }
        if let Ok(raw) = std::env::var("OPENMA_DORMANT_FREEZE_AFTER_MS")
            && let Ok(ms) = raw.trim().parse::<u64>()
            && ms > 0
        {
            cfg.dormant_freeze_after = Some(Duration::from_millis(ms));
        }
        cfg.claim_check_threshold_bytes = crate::api::resolve_claim_check_threshold_from_env();
        cfg
    }
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub struct EpisodeController {
    storage: Arc<dyn StoragePort>,
    blob_store: Option<Arc<dyn BlobStorePort>>,
    manifest_cache: Arc<ImmutableManifestCache>,
    doorbell: Arc<SessionDoorbell>,
    wake_notify: Arc<Notify>,
    model_port: Arc<dyn ModelPort>,
    env_factory: Arc<dyn EnvironmentBondFactory>,
    mcp_port: Option<Arc<dyn McpBondPort>>,
    mcp_wake: Arc<Notify>,
    mcp_ready_notify: Arc<Notify>,
    prefetch: Arc<dyn PrefetchStagingPort>,
    compaction_summarizer: Arc<dyn CompactionSummarizer>,
    config: ControllerConfig,
    permits: Arc<Semaphore>,
    ev_seq: AtomicU64,
    tick_cursor: AtomicUsize,
}

impl EpisodeController {
    pub fn new(
        storage: Arc<dyn StoragePort>,
        doorbell: Arc<SessionDoorbell>,
        wake_notify: Arc<Notify>,
        model_port: Arc<dyn ModelPort>,
        env_factory: Arc<dyn EnvironmentBondFactory>,
        config: ControllerConfig,
    ) -> Self {
        let concurrency = config.max_concurrent_episodes.max(1);
        Self {
            storage,
            blob_store: None,
            manifest_cache: Arc::new(ImmutableManifestCache::new(256)),
            doorbell,
            wake_notify,
            model_port,
            env_factory,
            mcp_port: None,
            mcp_wake: Arc::new(Notify::new()),
            mcp_ready_notify: Arc::new(Notify::new()),
            prefetch: Arc::new(InMemoryPrefetchStore::new()),
            compaction_summarizer: Arc::new(DeterministicCompactionSummarizer),
            config,
            permits: Arc::new(Semaphore::new(concurrency)),
            ev_seq: AtomicU64::new(1),
            tick_cursor: AtomicUsize::new(0),
        }
    }

    /// Overrides the out-of-band `PrefetchStagingPort` (e.g. shared store wired alongside
    /// `McpBondWorker` or Cloud SQL/D1 staging backend).
    pub fn with_prefetch_store(mut self, prefetch: Arc<dyn PrefetchStagingPort>) -> Self {
        self.prefetch = prefetch;
        self
    }

    pub fn prefetch_store(&self) -> Arc<dyn PrefetchStagingPort> {
        Arc::clone(&self.prefetch)
    }

    /// Overrides the compaction summarizer (defaults to deterministic zero-cost summarizer).
    pub fn with_compaction_summarizer(
        mut self,
        summarizer: Arc<dyn CompactionSummarizer>,
    ) -> Self {
        self.compaction_summarizer = summarizer;
        self
    }

    /// Attaches a shared `BlobStorePort` (`S3CompatibleBlobStore`, `LocalFsBlobStore`, or
    /// `InMemoryBlobStore`) enabling post-compaction active cold offloading, dormant full freeze,
    /// and transparent lazy hydration upon wake-on-write.
    pub fn with_blob_store(mut self, blob_store: Arc<dyn BlobStorePort>) -> Self {
        self.blob_store = Some(blob_store);
        if self.config.claim_check_threshold_bytes.is_none() {
            self.config.claim_check_threshold_bytes =
                crate::api::resolve_claim_check_threshold_from_env();
        }
        self
    }

    pub fn with_claim_check_threshold(mut self, threshold_bytes: Option<usize>) -> Self {
        self.config.claim_check_threshold_bytes = threshold_bytes.filter(|&b| b > 0);
        self
    }

    pub fn tiering_service(&self) -> Option<EventLogTieringService> {
        self.blob_store.as_ref().map(|b| {
            EventLogTieringService::new(self.storage.clone(), b.clone())
                .with_claim_check_threshold(self.config.claim_check_threshold_bytes)
                .with_manifest_cache(self.manifest_cache.clone())
        })
    }

    /// Runs a single dormant-thread cold-freeze sweep (`updated_at_ms <= now - idle_after_ms`).
    pub async fn sweep_dormant_threads_once(
        &self,
        idle_after_ms: i64,
        limit: usize,
    ) -> Result<Vec<OffloadOutcome>, StorageError> {
        let Some(tiering) = self.tiering_service() else {
            return Ok(Vec::new());
        };
        let now = self.now_ms();
        tiering
            .sweep_dormant_threads(now.saturating_sub(idle_after_ms.max(0)), now, limit)
            .await
    }

    /// Attaches an EventLog-decoupled `McpBondPort` + optional wake/ready `Notify` hints.
    /// `EpisodeController` NEVER imports concrete `openma-bond-*` crates.
    pub fn with_mcp_port(
        mut self,
        mcp_port: Arc<dyn McpBondPort>,
        mcp_wake: Arc<Notify>,
        mcp_ready_notify: Arc<Notify>,
    ) -> Self {
        self.mcp_port = Some(mcp_port);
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
        let mut last_sweep = Instant::now();
        loop {
            let dispatched = self.tick_once().await;
            if let Some(idle_dur) = self.config.dormant_freeze_after {
                let sweep_cadence = idle_dur.clamp(Duration::from_secs(1), Duration::from_secs(30));
                if last_sweep.elapsed() >= sweep_cadence {
                    last_sweep = Instant::now();
                    let _ = self
                        .sweep_dormant_threads_once(idle_dur.as_millis() as i64, 16)
                        .await;
                }
            }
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

    async fn load_mcp_context(&self, key: &ThreadKey) -> McpCatalogSnapshot {
        let Some(mcp_port) = &self.mcp_port else {
            return McpCatalogSnapshot::default();
        };
        mcp_port
            .load_thread_catalog(
                key,
                self.now_ms(),
                self.config.mcp_warmup_grace_window,
                &self.mcp_wake,
                &self.mcp_ready_notify,
            )
            .await
    }

    async fn hot_wait_for_external_results_batch(
        &self,
        key: &ThreadKey,
        call_ids: &[String],
        after_seq: u64,
        mut doorbell_rx: tokio::sync::broadcast::Receiver<DoorbellFrame>,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> Result<BTreeMap<String, SessionEventRecord>, ()> {
        let target: BTreeSet<&str> = call_ids.iter().map(String::as_str).collect();
        let mut collected: BTreeMap<String, SessionEventRecord> = BTreeMap::new();
        let deadline = Instant::now() + self.config.hot_wait_window;

        loop {
            if let Ok(evs) = self.storage.list_thread_events(key, after_seq).await {
                for ev in evs {
                    if is_external_result_event(&ev.event_type)
                        && let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str())
                        && target.contains(cid)
                    {
                        collected.entry(cid.to_string()).or_insert(ev);
                    }
                }
            }
            if collected.len() == target.len() {
                return Ok(collected);
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(collected);
            };
            let poll_wait = remaining.min(Duration::from_millis(25));
            tokio::select! {
                _ = wait_lease_lost(lease_lost_rx) => return Err(()),
                res = doorbell_rx.recv() => {
                    if let Ok(DoorbellFrame::Canonical(ev)) = res
                        && ev.thread_id == key.thread_id
                        && is_external_result_event(&ev.event_type)
                        && let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str())
                        && target.contains(cid)
                    {
                        collected.entry(cid.to_string()).or_insert(ev);
                        if collected.len() == target.len() {
                            return Ok(collected);
                        }
                    }
                }
                _ = tokio::time::sleep(poll_wait) => {}
            }
        }
    }

    async fn hot_wait_for_external_result(
        &self,
        key: &ThreadKey,
        call_id: &str,
        after_seq: u64,
        doorbell_rx: tokio::sync::broadcast::Receiver<DoorbellFrame>,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> Result<Option<SessionEventRecord>, ()> {
        let mut map = self
            .hot_wait_for_external_results_batch(
                key,
                &[call_id.to_string()],
                after_seq,
                doorbell_rx,
                lease_lost_rx,
            )
            .await?;
        Ok(map.remove(call_id))
    }

    /// Reconciles any `user.mcp_tool_result` / `user.custom_tool_result` that arrived during
    /// Cold Hibernation (or crash recovery) and has not yet produced an `agent.mcp_tool_result`.
    #[allow(clippy::too_many_arguments)]
    async fn reconcile_pending_external_results(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
    ) -> Result<bool, StorageError> {
        let mut produced_agent_results = BTreeSet::new();
        let mut pending_uses: BTreeMap<String, (String, String)> = BTreeMap::new();
        for ev in cached_events.iter() {
            if ev.event_type == "agent.mcp_tool_result" {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    produced_agent_results.insert(cid.to_string());
                }
            } else if ev.event_type == "agent.mcp_tool_use" {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    let srv = ev
                        .payload
                        .get("server_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let tool = ev
                        .payload
                        .get("tool_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    pending_uses.insert(cid.to_string(), (srv, tool));
                }
            }
        }

        let arrived: Vec<SessionEventRecord> = cached_events
            .iter()
            .filter(|ev| {
                is_external_result_event(&ev.event_type)
                    && ev
                        .payload
                        .get("call_id")
                        .and_then(|v| v.as_str())
                        .map(|cid| {
                            pending_uses.contains_key(cid) && !produced_agent_results.contains(cid)
                        })
                        .unwrap_or(false)
            })
            .cloned()
            .collect();

        let mut saw_ambiguous = false;
        if arrived.is_empty() {
            return Ok(false);
        }
        // Coalesce all arrived external results into ONE atomic runner commit!
        let t_res = self.now_ms();
        let mut agent_res_evs: Vec<NewEventInput> = Vec::with_capacity(arrived.len());
        for res_ev in arrived {
            let call_id = res_ev
                .payload
                .get("call_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let (server_name, tool_name) = pending_uses
                .get(&call_id)
                .cloned()
                .unwrap_or_default();
            *consumed_input_seq = (*consumed_input_seq).max(res_ev.thread_seq);

            let obs = external_result_to_observation(&call_id, &res_ev.payload);
            if matches!(obs, Observation::Ambiguous { .. }) {
                saw_ambiguous = true;
            }
            let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
            agent_res_evs.push(NewEventInput {
                event_id: self.next_ev_id("mcp_res"),
                event_type: "agent.mcp_tool_result".to_string(),
                dedupe_key: Some(format!("agent_mcp_res:{call_id}")),
                payload: serde_json::json!({
                    "call_id": call_id,
                    "server_name": server_name,
                    "tool_name": tool_name,
                    "observation": obs_json
                }),
                is_user_input: false,
                created_at_ms: t_res,
            });
        }
        let batch_len = agent_res_evs.len() as u64;
        self.commit_with_steering_refresh(
            key,
            epoch,
            applied_seq,
            cached_events,
            &agent_res_evs,
            |seq| ThreadHeadPatch {
                expected_applied_seq: seq,
                next_settled_seq: None,
                next_calls_settled_seq: Some(seq + batch_len),
                next_consumed_input_seq: Some(*consumed_input_seq),
                next_phase: "running".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 0,
                next_active_turn_id: Some(turn_id.to_string()),
                now_ms: t_res,
            },
        )
        .await?;
        Ok(saw_ambiguous)
    }

    /// Fail-closed crash recovery for Write-Ahead Logged `Pragmatic` / `ExternalMutating`
    /// `agent.tool_use` events that never received an `agent.tool_result` because the prior
    /// controller crashed or lost its lease mid-execution (Issue #775 / `INV-S2`).
    /// Emits `Observation::Ambiguous` so `DeterministicShield` forbids blind side-effect replay
    /// while permitting `Epistemic` inspection to disambiguate state.
    #[allow(clippy::too_many_arguments)]
    async fn reconcile_orphaned_pragmatic_tool_uses(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
    ) -> Result<bool, StorageError> {
        let mut closed_call_ids = BTreeSet::new();
        let mut pragmatic_uses: Vec<(String, String)> = Vec::new();
        for ev in cached_events.iter() {
            if ev.event_type == "agent.tool_result" || is_external_result_event(&ev.event_type) {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    closed_call_ids.insert(cid.to_string());
                }
            } else if ev.event_type == "agent.tool_use" {
                let cls = ev
                    .payload
                    .get("effect_class")
                    .and_then(|v| serde_json::from_value::<ActionEffectClass>(v.clone()).ok())
                    .unwrap_or(ActionEffectClass::Pragmatic);
                if cls != ActionEffectClass::Epistemic
                    && let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str())
                {
                    let name = ev
                        .payload
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("tool")
                        .to_string();
                    pragmatic_uses.push((cid.to_string(), name));
                }
            }
        }

        let orphaned: Vec<(String, String)> = pragmatic_uses
            .into_iter()
            .filter(|(cid, _)| !closed_call_ids.contains(cid))
            .collect();
        if orphaned.is_empty() {
            return Ok(false);
        }

        let t_now = self.now_ms();
        let mut res_evs = Vec::with_capacity(orphaned.len());
        for (call_id, name) in orphaned {
            let obs = Observation::Ambiguous {
                action_id: call_id.clone(),
                reason: format!(
                    "controller failover while pragmatic tool `{name}` was in-flight (INV-S2 fail-closed; do not blindly replay)"
                ),
            };
            let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
            res_evs.push(NewEventInput {
                event_id: self.next_ev_id("tr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{call_id}")),
                payload: serde_json::json!({
                    "call_id": call_id,
                    "name": name,
                    "observation": obs_json,
                    "recovered_from_wal": true,
                }),
                is_user_input: false,
                created_at_ms: t_now,
            });
        }
        let res_len = res_evs.len() as u64;
        self.commit_with_steering_refresh(
            key,
            epoch,
            applied_seq,
            cached_events,
            &res_evs,
            |seq| ThreadHeadPatch {
                expected_applied_seq: seq,
                next_settled_seq: None,
                next_calls_settled_seq: Some(seq + res_len),
                next_consumed_input_seq: Some(*consumed_input_seq),
                next_phase: "running".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 0,
                next_active_turn_id: Some(turn_id.to_string()),
                now_ms: t_now,
            },
        )
        .await?;
        Ok(true)
    }

    async fn execute_claimed_episode(
        &self,
        key: &ThreadKey,
        mut base_seq: u64,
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

        // Resolve Session, per-session CompactionPolicy, & Agent `pi`-style `(provider, model)` descriptor
        let (descriptor, agent_spec, session_config) = match self
            .storage
            .get_session(&key.workspace_id, &key.session_id)
            .await
            .ok()
            .flatten()
        {
            Some(sess) => {
                let (desc, spec) = match self
                    .storage
                    .get_agent(&key.workspace_id, &sess.agent_id)
                    .await
                    .ok()
                    .flatten()
                {
                    Some(agent) => (
                        ModelDescriptor {
                            provider: agent.provider,
                            model: agent.model,
                            provider_config_id: None,
                        },
                        agent.spec,
                    ),
                    None => (
                        ModelDescriptor {
                            provider: "local-demo".to_string(),
                            model: "local-demo-v2".to_string(),
                            provider_config_id: None,
                        },
                        serde_json::json!({}),
                    ),
                };
                (desc, spec, sess.config)
            }
            None => return,
        };
        let parent_depth: u64 = if key.thread_id.starts_with("sthr_")
            || key.thread_id.starts_with("eval_")
        {
            1
        } else {
            0
        };
        let parent_shield = agent_spec
            .get("shield_level")
            .and_then(|v| v.as_str())
            .and_then(parse_shield_level)
            .unwrap_or(ShieldLevel::Standard);
        let delegation_cfg = if parent_depth == 0 {
            DelegationConfig::from_agent_spec(&agent_spec)
        } else {
            DelegationConfig::default()
        };
        let delegation_tool_schemas = delegation_cfg.tool_schemas();
        let effective_compaction =
            CompactionPolicy::resolve_for_session(&session_config, &self.config.compaction);
        let session_memory_store_id = session_config
            .get("memory_store_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        // Refresh head under our newly acquired lease
        if let Ok(fresh) = self.storage.read_head(key).await {
            base_seq = fresh.base_seq;
            applied_seq = fresh.applied_seq;
            consumed_input_seq = consumed_input_seq.max(fresh.last_input_seq);
        }

        // Load thread event window ONCE from `base_seq`:
        //  - ActiveHot (`archived_seq <= base_seq`): 0 cold blob reads (hot SQL only)
        //  - ColdFrozen after wake-on-write (`archived_seq > base_seq`): transparently lazy-hydrates
        //    `(base_seq, archived_seq]` from BlobStorePort + hot SQL tail!
        let mut cached_events = if let Some(tiering) = self.tiering_service() {
            tiering
                .read_thread_events_tiered(key, base_seq, None)
                .await
                .map(|r| r.events)
                .unwrap_or_default()
        } else {
            self.storage
                .list_thread_events(key, base_seq)
                .await
                .unwrap_or_default()
        };

        // 1. Emit `session.status_running` via epoch-fenced CAS #4
        let now = self.now_ms();
        let running_ev = NewEventInput {
            event_id: self.next_ev_id("run"),
            event_type: "session.status_running".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "owner_id": self.config.owner_id,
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

        // 2. Reconcile any external tool results that arrived while parked in Cold Hibernation (`RequiresAction`)
        //    AND fail-closed any orphaned Pragmatic WAL `agent.tool_use` from a crashed previous epoch (Issue #775 / INV-S2).
        let resumed_ext_ambiguous = match self
            .reconcile_pending_external_results(
                key,
                epoch,
                &turn_id,
                &mut applied_seq,
                &mut consumed_input_seq,
                &mut cached_events,
            )
            .await
        {
            Ok(amb) => amb,
            Err(_) => return,
        };
        let resumed_wal_ambiguous = match self
            .reconcile_orphaned_pragmatic_tool_uses(
                key,
                epoch,
                &turn_id,
                &mut applied_seq,
                &mut consumed_input_seq,
                &mut cached_events,
            )
            .await
        {
            Ok(amb) => amb,
            Err(_) => return,
        };
        let resumed_ambiguous = resumed_ext_ambiguous || resumed_wal_ambiguous;

        // Load frozen MCP catalog context (0ms when Ready; up to 3s grace window when Pending).
        let mut mcp_ctx = self.load_mcp_context(key).await;

        // 2b. Formally Verified Pre-Inference Compaction Cutover (`INV-S11`):
        // Supports `Disabled`, `SyncOnly` (default, zero background work), and `HybridAsync`
        // (0ms CAS promotion of kv_entries draft + stale-draft discard + sync emergency fallback).
        // Atomically advances MCP `window_generation` & unfreezes drifted schemas whenever `base_seq` moves!
        let last_compaction_seq = cached_events
            .iter()
            .rev()
            .find(|e| e.event_type == "session.compaction")
            .map_or(0, |e| e.thread_seq);
        let explicit_compact_requested = cached_events.iter().any(|e| {
            e.event_type == "user.compact"
                && e.thread_seq > base_seq
                && e.thread_seq > last_compaction_seq
        });
        let last_idle_seq = cached_events
            .iter()
            .rev()
            .find(|e| e.event_type == "session.status_idle")
            .map_or(0, |e| e.thread_seq);
        let last_interrupt_seq = cached_events
            .iter()
            .rev()
            .find(|e| e.event_type == "user.interrupt")
            .map_or(0, |e| e.thread_seq);
        let has_new_user_message = cached_events.iter().any(|e| {
            (e.event_type == "user.message" || e.event_type == "user.define_outcome")
                && e.thread_seq > last_idle_seq
        });
        let has_new_input_after_interrupt = cached_events.iter().any(|e| {
            (e.event_type == "user.message"
                || e.event_type == "user.define_outcome"
                || is_external_result_event(&e.event_type))
                && e.thread_seq > last_idle_seq.max(last_interrupt_seq)
        });
        let is_compact_only_turn = explicit_compact_requested && !has_new_user_message;
        let is_interrupt_only_turn = last_interrupt_seq > last_idle_seq
            && !has_new_input_after_interrupt
            && !is_compact_only_turn;
        let mut interrupt_rx = self
            .doorbell
            .subscribe(&key.workspace_id, &key.session_id)
            .await;
        let turn_interrupt_floor = last_interrupt_seq;

        let fresh_head = self.storage.read_head(key).await.ok();
        if let Some(ref fh) = fresh_head {
            base_seq = fh.base_seq;
            applied_seq = fh.applied_seq;
            let settled_seq = fh.settled_seq;
            let calls_settled_seq = fh.calls_settled_seq;
            let open_calls_count = fh.open_calls_count;
            let ambiguous_unreconciled = resumed_ambiguous
                || has_unreconciled_ambiguous_in_events(&cached_events, base_seq);

            let kv_key = compaction_draft_kv_key(&key.workspace_id, &key.session_id, &key.thread_id);
            let mut ready_draft: Option<CompactionDraft> = None;
            if effective_compaction.mode == CompactionMode::HybridAsync
                && let Ok(Some(raw_draft)) = self
                    .storage
                    .get_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key, self.now_ms())
                    .await
                && let Ok(draft) = serde_json::from_value::<CompactionDraft>(raw_draft)
            {
                if draft.from_base_seq < base_seq {
                    // Formally verified stale-draft discard (`discard_stale_draft` in `thread_compaction.ilvm`)
                    let _ = self
                        .storage
                        .delete_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key)
                        .await;
                } else {
                    ready_draft = Some(draft);
                }
            }

            let prior_drift_voi_renew = effective_compaction.renew_on_mcp_drift
                && effective_compaction.mode != CompactionMode::Disabled
                && mcp_ctx.has_schema_drift
                && base_seq < settled_seq.min(calls_settled_seq);

            let cut_decision = decide_compaction_cutover(
                &effective_compaction,
                &cached_events,
                base_seq,
                settled_seq,
                calls_settled_seq,
                open_calls_count,
                ambiguous_unreconciled,
                explicit_compact_requested,
                prior_drift_voi_renew,
                ready_draft.as_ref(),
            );

            let mut compacted_now = false;
            match cut_decision {
                CompactionCutDecision::None => {}
                CompactionCutDecision::RefusedUnsettled { reason } => {
                    if explicit_compact_requested {
                        let t_ref = self.now_ms();
                        let ref_ev = NewEventInput {
                            event_id: self.next_ev_id("cmp_ref"),
                            event_type: "session.compaction_refused".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "reason": reason,
                                "base_seq": base_seq,
                                "open_calls_count": open_calls_count,
                                "ambiguous_unreconciled": ambiguous_unreconciled
                            }),
                            is_user_input: false,
                            created_at_ms: t_ref,
                        };
                        let _ = self
                            .commit_with_steering_refresh(
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &[ref_ev],
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: None,
                                    next_consumed_input_seq: Some(consumed_input_seq),
                                    next_phase: "running".to_string(),
                                    next_ready_kind: "none".to_string(),
                                    next_wake_at_ms: None,
                                    next_open_calls_count: open_calls_count,
                                    next_active_turn_id: Some(turn_id.clone()),
                                    now_ms: t_ref,
                                },
                            )
                            .await;
                    }
                }
                CompactionCutDecision::PromoteAsyncDraft(draft) => {
                    if verify_compaction_cutover_rv(
                        true,
                        base_seq,
                        draft.through_seq,
                        settled_seq,
                        calls_settled_seq,
                        open_calls_count,
                        ambiguous_unreconciled,
                    )
                    .is_ok()
                        && self
                            .commit_compaction_with_retry(
                                key,
                                epoch,
                                &mut base_seq,
                                &mut applied_seq,
                                &mut cached_events,
                                draft.from_base_seq,
                                draft.through_seq,
                                draft.compacted_events,
                                draft.summary,
                                "hybrid_async_promote",
                            )
                            .await
                            .is_ok()
                    {
                        let _ = self
                            .storage
                            .delete_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key)
                            .await;
                        compacted_now = true;
                    }
                }
                CompactionCutDecision::RunSyncCompaction {
                    from_base_seq,
                    through_seq,
                } => {
                    if verify_compaction_cutover_rv(
                        false,
                        base_seq,
                        through_seq,
                        settled_seq,
                        calls_settled_seq,
                        open_calls_count,
                        ambiguous_unreconciled,
                    )
                    .is_ok()
                    {
                        let (prior_summary, _) =
                            slice_events_for_active_window(&cached_events, from_base_seq);
                        let slice: Vec<SessionEventRecord> = cached_events
                            .iter()
                            .filter(|e| {
                                e.thread_seq > from_base_seq
                                    && e.thread_seq <= through_seq
                                    && e.event_type != "session.compaction"
                            })
                            .cloned()
                            .collect();
                        let summary = match self
                            .compaction_summarizer
                            .summarize(&slice, prior_summary.as_deref())
                            .await
                        {
                            Ok(s) => s,
                            Err(_) => build_deterministic_compaction_summary(
                                &slice,
                                prior_summary.as_deref(),
                            ),
                        };
                        if self
                            .commit_compaction_with_retry(
                                key,
                                epoch,
                                &mut base_seq,
                                &mut applied_seq,
                                &mut cached_events,
                                from_base_seq,
                                through_seq,
                                slice.len(),
                                summary,
                                "sync_compaction",
                            )
                            .await
                            .is_ok()
                        {
                            let _ = self
                                .storage
                                .delete_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key)
                                .await;
                            compacted_now = true;
                        }
                    }
                }
            }

            if compacted_now
                && let Some(mcp_port) = &self.mcp_port
                && mcp_port.advance_compaction_window(key, self.now_ms()).await
            {
                self.mcp_wake.notify_one();
                mcp_ctx = self.load_mcp_context(key).await;
            }
        }

        // Deterministically restore `activated_tools` / `unlocked_tools` strictly from the active
        // post-compaction EventLog window (`thread_seq > base_seq`)!
        if let Some(mcp_port) = &self.mcp_port {
            let (_, active_for_mcp) = slice_events_for_active_window(&cached_events, base_seq);
            mcp_port.restore_activated_from_events(&mut mcp_ctx, &active_for_mcp);
        }

        // 3. Provision & Claim Environment Bond session via narrow `EnvironmentBondFactory` port
        let env_bond: Arc<dyn EnvironmentSession> = match self
            .env_factory
            .provision_and_claim(&key.session_id, &key.thread_id)
        {
            Ok(b) => b,
            Err(err) => {
                self.emit_terminal_error(key, &mut applied_seq, consumed_input_seq, epoch, &err)
                    .await;
                return;
            }
        };

        // 4. Drive 100% Stateless POMDP Loop step-by-step using `reconstruct_episode` + `reduce_stateless_step`
        let max_session_steps = session_config
            .get("max_session_steps")
            .and_then(|v| v.as_u64());
        let max_cost_picodollars = session_config
            .get("max_cost_picodollars")
            .and_then(|v| v.as_u64())
            .unwrap_or(1_000_000_000);
        let initial_budget = Budget::new(
            max_session_steps.unwrap_or(self.config.max_steps_per_turn),
            max_cost_picodollars,
        );
        let priors = Priors::default();
        let mut interrupted_by_seq: Option<u64> = if is_interrupt_only_turn {
            Some(last_interrupt_seq)
        } else {
            None
        };

        if !resumed_ambiguous && !is_compact_only_turn && !is_interrupt_only_turn {
            'step_loop: loop {
                if *lease_lost_rx.borrow() {
                    break;
                }
                if let Some(int_seq) = self
                    .find_pending_interrupt_seq(key, applied_seq, turn_interrupt_floor)
                    .await
                {
                    consumed_input_seq = consumed_input_seq.max(int_seq);
                    interrupted_by_seq = Some(int_seq);
                    break;
                }
                let latest_checkpoint = extract_latest_compaction_checkpoint(&cached_events);
                let (_, active_window_events) =
                    slice_events_for_active_window(&cached_events, base_seq);
                let history = build_turn_history(&key.thread_id, &active_window_events);
                let turn_episode = reconstruct_episode(
                    turn_id.clone(),
                    epoch,
                    parent_shield,
                    Budget::new(self.config.max_steps_per_turn, max_cost_picodollars),
                    &history,
                );
                let episode = if max_session_steps.is_some() {
                    reconstruct_episode_with_checkpoint(
                        turn_id.clone(),
                        epoch,
                        parent_shield,
                        initial_budget,
                        latest_checkpoint.as_ref(),
                        &history,
                    )
                } else {
                    turn_episode.clone()
                };
                let step_index = turn_episode.budget.spent_steps as usize;
                if episode.terminal
                    || episode.budget.is_exhausted()
                    || step_index >= self.config.max_steps_per_turn as usize
                {
                    break;
                }

                let belief = project_belief(
                    &key.thread_id,
                    base_seq,
                    &cached_events,
                    &effective_compaction,
                    &episode,
                    &mcp_ctx,
                    session_memory_store_id.as_deref(),
                    &delegation_tool_schemas,
                );

                // Official CMA `span.model_request_start` + pre-allocated stable IDs for
                // ephemeral `event_start`/`event_delta` previews so final canonical
                // `agent.message`/`agent.thinking` reuse the exact same `event_id` (#585).
                let request_start_id = self.next_ev_id("mreq");
                let preview_msg_id = self.next_ev_id("msg");
                let preview_thinking_id = self.next_ev_id("thk");
                let t_req_start = self.now_ms();
                let span_start_ev = NewEventInput {
                    event_id: request_start_id.clone(),
                    event_type: "span.model_request_start".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "model_request_start_id": request_start_id,
                        "provider": descriptor.provider,
                        "model": descriptor.model,
                        "step_index": step_index,
                        "turn_id": turn_id,
                        "epoch": epoch,
                    }),
                    is_user_input: false,
                    created_at_ms: t_req_start,
                };
                if self
                    .commit_with_steering_refresh(
                        key,
                        epoch,
                        &mut applied_seq,
                        &mut cached_events,
                        &[span_start_ev],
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
                            now_ms: t_req_start,
                        },
                    )
                    .await
                    .is_err()
                {
                    let _ = env_bond.release_and_tombstone();
                    return;
                }

                // Stream model response while:
                //  (a) pushing epoch-fenced CMA `event_start`/`event_delta` previews via Doorbell
                //      (NEVER written to SQL EventLog),
                //  (b) launching zero-canonical-pollution Speculative Prefetch for pure reads (`INV-S9`),
                //  (c) racing against lease loss and real-time `user.interrupt` cancellation!
                let attempt_id = format!("{turn_id}_step_{step_index}");
                let pinned_epoch = self
                    .prefetch
                    .current_write_epoch(&key.workspace_id, &key.session_id)
                    .await;
                let mut saw_non_epistemic = false;
                let mut msg_preview_started = false;
                let mut thinking_preview_started = false;
                let mut prefetch_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();

                let turn_out = {
                    let prefetch_store = Arc::clone(&self.prefetch);
                    let env_for_pf = Arc::clone(&env_bond);
                    let doorbell_for_delta = Arc::clone(&self.doorbell);
                    let ws_id = key.workspace_id.clone();
                    let sess_id = key.session_id.clone();
                    let tid_for_delta = key.thread_id.clone();
                    let req_id_for_delta = request_start_id.clone();
                    let msg_id_for_delta = preview_msg_id.clone();
                    let thk_id_for_delta = preview_thinking_id.clone();
                    let attempt_clone = attempt_id.clone();
                    let cmd_timeout = self.config.command_timeout;
                    let enable_pf = self.config.enable_speculative_prefetch;
                    let mut on_delta = |delta: ModelDelta| {
                        match delta {
                            ModelDelta::ThinkingStart => {
                                // Per CMA BetaManagedAgentsAgentThinkingPreview: start-only preview!
                                if !thinking_preview_started {
                                    thinking_preview_started = true;
                                    doorbell_for_delta.publish_ephemeral(EphemeralPreviewFrame {
                                        workspace_id: ws_id.clone(),
                                        session_id: sess_id.clone(),
                                        thread_id: tid_for_delta.clone(),
                                        epoch,
                                        stream_kind: CmaDeltaStreamKind::AgentThinking,
                                        sse_event: "event_start",
                                        payload: serde_json::json!({
                                            "type": "event_start",
                                            "session_thread_id": tid_for_delta,
                                            "model_request_start_id": req_id_for_delta,
                                            "event": {
                                                "id": thk_id_for_delta,
                                                "type": "agent.thinking",
                                            }
                                        }),
                                    });
                                }
                            }
                            ModelDelta::TextDelta(chunk) => {
                                if chunk.is_empty() {
                                    return;
                                }
                                if !msg_preview_started {
                                    msg_preview_started = true;
                                    doorbell_for_delta.publish_ephemeral(EphemeralPreviewFrame {
                                        workspace_id: ws_id.clone(),
                                        session_id: sess_id.clone(),
                                        thread_id: tid_for_delta.clone(),
                                        epoch,
                                        stream_kind: CmaDeltaStreamKind::AgentMessage,
                                        sse_event: "event_start",
                                        payload: serde_json::json!({
                                            "type": "event_start",
                                            "session_thread_id": tid_for_delta,
                                            "model_request_start_id": req_id_for_delta,
                                            "event": {
                                                "id": msg_id_for_delta,
                                                "type": "agent.message",
                                            }
                                        }),
                                    });
                                }
                                doorbell_for_delta.publish_ephemeral(EphemeralPreviewFrame {
                                    workspace_id: ws_id.clone(),
                                    session_id: sess_id.clone(),
                                    thread_id: tid_for_delta.clone(),
                                    epoch,
                                    stream_kind: CmaDeltaStreamKind::AgentMessage,
                                    sse_event: "event_delta",
                                    payload: serde_json::json!({
                                        "type": "event_delta",
                                        "session_thread_id": tid_for_delta,
                                        "event_id": msg_id_for_delta,
                                        "delta": {
                                            "type": "content_delta",
                                            "index": 0,
                                            "content": {
                                                "type": "text",
                                                "text": chunk,
                                            }
                                        }
                                    }),
                                });
                            }
                            ModelDelta::ToolInputDelta { .. } => {}
                            ModelDelta::ToolCallReady(action) => {
                                if !enable_pf || saw_non_epistemic {
                                    saw_non_epistemic = true;
                                    return;
                                }
                                let scope = infer_action_scope(&action);
                                let is_pure_env_read = action.effect_class
                                    == ActionEffectClass::Epistemic
                                    && !scope.is_mutating()
                                    && matches!(
                                        action.kind.as_str(),
                                        "read_file" | "list_dir" | "bash"
                                    );
                                if !is_pure_env_read {
                                    saw_non_epistemic = true;
                                    return;
                                }
                                let pf = Arc::clone(&prefetch_store);
                                let env_s = Arc::clone(&env_for_pf);
                                let ws = ws_id.clone();
                                let ss = sess_id.clone();
                                let att = attempt_clone.clone();
                                prefetch_handles.push(tokio::spawn(async move {
                                    let pf_key = SpeculativePrefetchKey::new(
                                        &ws,
                                        &ss,
                                        pinned_epoch,
                                        "env",
                                        &action.kind,
                                        &action.params,
                                    );
                                    let now = now_ms_raw();
                                    if !pf
                                        .try_claim_pending(&pf_key, &att, now, DEFAULT_PREFETCH_TTL_MS)
                                        .await
                                    {
                                        return;
                                    }
                                    let obs = env_s.step_async(&action, cmd_timeout).await;
                                    match &obs {
                                        Observation::Deterministic { .. }
                                        | Observation::Noisy { .. } => {
                                            if let Ok(v) = serde_json::to_value(&obs) {
                                                pf.mark_ready(&pf_key, &att, v, now_ms_raw()).await;
                                            } else {
                                                pf.mark_failed(&pf_key, &att, now_ms_raw()).await;
                                            }
                                        }
                                        _ => {
                                            pf.mark_failed(&pf_key, &att, now_ms_raw()).await;
                                        }
                                    }
                                }));
                            }
                        }
                    };

                    tokio::select! {
                        biased;
                        int_seq = wait_for_user_interrupt(
                            &self.storage,
                            key,
                            &mut interrupt_rx,
                            turn_interrupt_floor,
                        ) => {
                            for h in prefetch_handles {
                                h.abort();
                            }
                            self.prefetch.abort_attempt(&attempt_id).await;
                            consumed_input_seq = consumed_input_seq.max(int_seq);
                            // Per CMA contract: interrupted model request produces NO buffered
                            // agent.message; its terminal span.model_request_end closes previews!
                            let t_int = self.now_ms();
                            let span_end_ev = NewEventInput {
                                event_id: self.next_ev_id("mreq_end"),
                                event_type: "span.model_request_end".to_string(),
                                dedupe_key: None,
                                payload: serde_json::json!({
                                    "model_request_start_id": request_start_id,
                                    "is_error": false,
                                    "interrupted": true,
                                    "model_usage": {
                                        "input_tokens": 0,
                                        "output_tokens": 0,
                                        "cache_read_input_tokens": 0,
                                        "cache_creation_input_tokens": 0,
                                    },
                                    "epoch": epoch,
                                }),
                                is_user_input: false,
                                created_at_ms: t_int,
                            };
                            let _ = self
                                .commit_with_steering_refresh(
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &[span_end_ev],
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
                                        now_ms: t_int,
                                    },
                                )
                                .await;
                            interrupted_by_seq = Some(int_seq);
                            break 'step_loop;
                        }
                        _ = wait_lease_lost(&mut lease_lost_rx) => {
                            for h in prefetch_handles {
                                h.abort();
                            }
                            self.prefetch.abort_attempt(&attempt_id).await;
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                        res = self.model_port.select_next_streaming(&descriptor, &belief, step_index, &mut on_delta) => match res {
                            Ok(out) => out,
                            Err(err) => {
                                for h in prefetch_handles {
                                    h.abort();
                                }
                                self.prefetch.abort_attempt(&attempt_id).await;
                                let _ = env_bond.release_and_tombstone();
                                self.emit_terminal_error_with_span(
                                    key,
                                    &mut applied_seq,
                                    consumed_input_seq,
                                    epoch,
                                    Some(&request_start_id),
                                    &err,
                                )
                                .await;
                                return;
                            }
                        },
                    }
                };

                // Record immutable fixed-point token & picodollar metering ledger (`usage_events`, table #16)
                if turn_out.input_tokens > 0 || turn_out.output_tokens > 0 {
                    let cost_picodollars = estimate_turn_cost_picodollars(
                        &descriptor.provider,
                        &descriptor.model,
                        turn_out.input_tokens,
                        turn_out.output_tokens,
                        turn_out.cache_read_input_tokens,
                        turn_out.cache_creation_input_tokens,
                    );
                    let usage_ev = UsageEventRecord {
                        workspace_id: key.workspace_id.clone(),
                        usage_event_id: self.next_ev_id("usage"),
                        session_id: key.session_id.clone(),
                        thread_id: key.thread_id.clone(),
                        provider: descriptor.provider.clone(),
                        model: descriptor.model.clone(),
                        input_tokens: turn_out.input_tokens,
                        output_tokens: turn_out.output_tokens,
                        cost_picodollars,
                        created_at_ms: self.now_ms(),
                    };
                    let _ = self.storage.record_usage_event(usage_ev).await;
                }

                let model_usage_json = serde_json::json!({
                    "input_tokens": turn_out.input_tokens,
                    "output_tokens": turn_out.output_tokens,
                    "cache_read_input_tokens": turn_out.cache_read_input_tokens,
                    "cache_creation_input_tokens": turn_out.cache_creation_input_tokens,
                });

                let transition = reduce_stateless_step(
                    turn_id.clone(),
                    epoch,
                    parent_shield,
                    initial_budget,
                    &history,
                    &priors,
                    turn_out.proposal,
                );

                // For non-Complete transitions (tool dispatches / suspend), close the model
                // request span immediately before executing actions (concluding any thinking or
                // pre-tool preview cleanly per CMA contract).
                if !matches!(
                    transition,
                    StatelessTransition::Complete { .. } | StatelessTransition::Halt { .. }
                ) {
                    let t_span = self.now_ms();
                    let mut span_batch = Vec::new();
                    if thinking_preview_started {
                        span_batch.push(NewEventInput {
                            event_id: preview_thinking_id.clone(),
                            event_type: "agent.thinking".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "model_request_start_id": request_start_id,
                                "epoch": epoch,
                            }),
                            is_user_input: false,
                            created_at_ms: t_span,
                        });
                    }
                    span_batch.push(NewEventInput {
                        event_id: self.next_ev_id("mreq_end"),
                        event_type: "span.model_request_end".to_string(),
                        dedupe_key: None,
                        payload: serde_json::json!({
                            "model_request_start_id": request_start_id,
                            "is_error": false,
                            "model_usage": model_usage_json,
                            "epoch": epoch,
                        }),
                        is_user_input: false,
                        created_at_ms: t_span,
                    });
                    let batch_len = span_batch.len() as u64;
                    if self
                        .commit_with_steering_refresh(
                            key,
                            epoch,
                            &mut applied_seq,
                            &mut cached_events,
                            &span_batch,
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + batch_len),
                                next_consumed_input_seq: Some(consumed_input_seq),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(turn_id.clone()),
                                now_ms: t_span,
                            },
                        )
                        .await
                        .is_err()
                    {
                        let _ = env_bond.release_and_tombstone();
                        return;
                    }
                }

                match transition {
                    StatelessTransition::DispatchAction { action, .. }
                        if is_delegation_action_kind(&action.kind) =>
                    {
                        let outcome = self
                            .execute_delegation_batch(
                                key,
                                epoch,
                                &turn_id,
                                parent_depth,
                                parent_shield,
                                episode.budget,
                                &descriptor,
                                &delegation_cfg,
                                &env_bond,
                                &effective_compaction,
                                session_memory_store_id.as_deref(),
                                &[action],
                                &mut applied_seq,
                                &mut consumed_input_seq,
                                &mut cached_events,
                                &mut interrupt_rx,
                                turn_interrupt_floor,
                                &mut lease_lost_rx,
                            )
                            .await;
                        match outcome {
                            DelegationBatchStatus::Completed => {}
                            DelegationBatchStatus::Interrupted(int_seq) => {
                                consumed_input_seq = consumed_input_seq.max(int_seq);
                                interrupted_by_seq = Some(int_seq);
                                break 'step_loop;
                            }
                            DelegationBatchStatus::LeaseLost => {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                        }
                    }
                    StatelessTransition::DispatchAction { action, .. }
                        if matches!(
                            action.kind.as_str(),
                            "memory_list" | "memory_read" | "memory_write"
                        ) =>
                    {
                        let is_mutating = action.effect_class != ActionEffectClass::Epistemic;
                        if is_mutating {
                            // WAL-first for Pragmatic memory_write (Issue #775 / INV-S2)
                            let t_wal = self.now_ms();
                            let wal_use = NewEventInput {
                                event_id: self.next_ev_id("tu"),
                                event_type: "agent.tool_use".to_string(),
                                dedupe_key: None,
                                payload: serde_json::json!({
                                    "call_id": action.id,
                                    "name": action.kind,
                                    "effect_class": action.effect_class,
                                    "input": action.params
                                }),
                                is_user_input: false,
                                created_at_ms: t_wal,
                            };
                            if self
                                .commit_with_steering_refresh(
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &[wal_use],
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: None,
                                        next_consumed_input_seq: Some(consumed_input_seq),
                                        next_phase: "running".to_string(),
                                        next_ready_kind: "none".to_string(),
                                        next_wake_at_ms: None,
                                        next_open_calls_count: 1,
                                        next_active_turn_id: Some(turn_id.clone()),
                                        now_ms: t_wal,
                                    },
                                )
                                .await
                                .is_err()
                            {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                        }

                        let obs = self
                            .execute_memory_tool_action(
                                key,
                                session_memory_store_id.as_deref(),
                                &action,
                            )
                            .await;
                        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
                        let t_now = self.now_ms();
                        let batch = if is_mutating {
                            vec![NewEventInput {
                                event_id: self.next_ev_id("tr"),
                                event_type: "agent.tool_result".to_string(),
                                dedupe_key: Some(format!("res:{}", action.id)),
                                payload: serde_json::json!({
                                    "call_id": action.id,
                                    "name": action.kind,
                                    "observation": obs_json
                                }),
                                is_user_input: false,
                                created_at_ms: t_now,
                            }]
                        } else {
                            vec![
                                NewEventInput {
                                    event_id: self.next_ev_id("tu"),
                                    event_type: "agent.tool_use".to_string(),
                                    dedupe_key: None,
                                    payload: serde_json::json!({
                                        "call_id": action.id,
                                        "name": action.kind,
                                        "effect_class": action.effect_class,
                                        "input": action.params
                                    }),
                                    is_user_input: false,
                                    created_at_ms: t_now,
                                },
                                NewEventInput {
                                    event_id: self.next_ev_id("tr"),
                                    event_type: "agent.tool_result".to_string(),
                                    dedupe_key: Some(format!("res:{}", action.id)),
                                    payload: serde_json::json!({
                                        "call_id": action.id,
                                        "name": action.kind,
                                        "observation": obs_json
                                    }),
                                    is_user_input: false,
                                    created_at_ms: t_now,
                                },
                            ]
                        };
                        let batch_len = batch.len() as u64;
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
                                    next_calls_settled_seq: Some(seq + batch_len),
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
                    StatelessTransition::DispatchAction { action, .. }
                        if action.kind == "tool_search" =>
                    {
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
                        let unlocked = self
                            .mcp_port
                            .as_ref()
                            .map(|p| p.search_tools(&mut mcp_ctx, query, limit))
                            .unwrap_or_default();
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
                        let t_now = self.now_ms();
                        let batch = vec![
                            NewEventInput {
                                event_id: self.next_ev_id("tu"),
                                event_type: "agent.tool_use".to_string(),
                                dedupe_key: None,
                                payload: serde_json::json!({
                                    "call_id": action.id,
                                    "name": "tool_search",
                                    "effect_class": action.effect_class,
                                    "input": action.params
                                }),
                                is_user_input: false,
                                created_at_ms: t_now,
                            },
                            NewEventInput {
                                event_id: self.next_ev_id("tr"),
                                event_type: "agent.tool_result".to_string(),
                                dedupe_key: Some(format!("res:{}", action.id)),
                                payload: serde_json::json!({
                                    "call_id": action.id,
                                    "name": "tool_search",
                                    "observation": obs_json
                                }),
                                is_user_input: false,
                                created_at_ms: t_now,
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
                    StatelessTransition::DispatchAction { action, .. }
                        if action.kind == "mcp_call" =>
                    {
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
                            .map(str::to_string)
                            .or_else(|| mcp_ctx.server_routes.get(&server_name).cloned())
                            .unwrap_or_else(|| "cloud".to_string());
                        let arguments = action
                            .params
                            .get("arguments")
                            .cloned()
                            .unwrap_or_else(|| serde_json::json!({}));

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

                        if let Some(mcp_port) = &self.mcp_port {
                            mcp_port
                                .bump_call_demand(&key.workspace_id, &key.session_id, &route, t_call)
                                .await;
                            self.mcp_wake.notify_one();
                        }

                        // Step A: Short in-memory Hot Wait for fast tools
                        let wait_res = self
                            .hot_wait_for_external_result(
                                key,
                                &action.id,
                                wait_after_seq,
                                doorbell_rx,
                                &mut lease_lost_rx,
                            )
                            .await;
                        let Ok(mut opt_result_ev) = wait_res else {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        };

                        // Step B: Hot-wait expired -> gracefully park into Cold Hibernation (`RequiresAction`)
                        // releasing lease & RAM! Protected by `WHERE applied_seq = ?` against late-arriving results.
                        if opt_result_ev.is_none() {
                            for _ in 0..3 {
                                match self
                                    .storage
                                    .park_thread_for_calls(
                                        key,
                                        &self.config.owner_id,
                                        epoch,
                                        applied_seq,
                                        consumed_input_seq,
                                        1,
                                        self.now_ms(),
                                    )
                                    .await
                                {
                                    Ok(_) => {
                                        // Parked cleanly! Drop sandbox, heartbeat, and RAM; resume on EventLog result!
                                        let _ = env_bond.release_and_tombstone();
                                        return;
                                    }
                                    Err(StorageError::CasConflict { .. }) => {
                                        // Event arrived right at the boundary: check if it's our tool result!
                                        if let Ok(delta) =
                                            self.storage.list_thread_events(key, wait_after_seq).await
                                        {
                                            if let Some(found) = delta.iter().find(|e| {
                                                is_external_result_event(&e.event_type)
                                                    && e.payload.get("call_id").and_then(|v| v.as_str())
                                                        == Some(action.id.as_str())
                                            }) {
                                                opt_result_ev = Some(found.clone());
                                                break;
                                            }
                                            for ev in delta {
                                                if ev.thread_seq
                                                    > cached_events.last().map_or(0, |e| e.thread_seq)
                                                {
                                                    cached_events.push(ev);
                                                }
                                            }
                                        }
                                        if let Ok(fresh) = self.storage.read_head(key).await {
                                            applied_seq = fresh.applied_seq;
                                        } else {
                                            let _ = env_bond.release_and_tombstone();
                                            return;
                                        }
                                    }
                                    Err(_) => {
                                        let _ = env_bond.release_and_tombstone();
                                        return;
                                    }
                                }
                            }
                        }

                        // Result arrived hot! Sync EventLog delta and emit `agent.mcp_tool_result`
                        let Some(res_ev) = opt_result_ev else {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        };
                        if let Ok(fresh) = self.storage.read_head(key).await {
                            if let Ok(delta) = self.storage.list_thread_events(key, applied_seq).await
                            {
                                for ev in delta {
                                    if ev.thread_seq > cached_events.last().map_or(0, |e| e.thread_seq)
                                    {
                                        cached_events.push(ev);
                                    }
                                }
                            }
                            applied_seq = fresh.applied_seq;
                        }
                        consumed_input_seq = consumed_input_seq.max(res_ev.thread_seq);

                        let obs = external_result_to_observation(&action.id, &res_ev.payload);
                        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
                        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
                        let t_res = self.now_ms();
                        let agent_res_ev = NewEventInput {
                            event_id: self.next_ev_id("mcp_res"),
                            event_type: "agent.mcp_tool_result".to_string(),
                            dedupe_key: Some(format!("agent_mcp_res:{}", action.id)),
                            payload: serde_json::json!({
                                "call_id": action.id,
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
                            break;
                        }
                    }
                    StatelessTransition::DispatchAction { action, .. } => {
                        let is_mutating = action.effect_class != ActionEffectClass::Epistemic;
                        if is_mutating {
                            // Issue #775 / INV-S2: Write-Ahead Log `agent.tool_use` BEFORE executing
                            // any Pragmatic/ExternalMutating side effect so a crash/failover can
                            // NEVER lose track of an already-dispatched tool and execute it twice!
                            let t_wal = self.now_ms();
                            let wal_use = NewEventInput {
                                event_id: self.next_ev_id("tu"),
                                event_type: "agent.tool_use".to_string(),
                                dedupe_key: None,
                                payload: serde_json::json!({
                                    "call_id": action.id,
                                    "name": action.kind,
                                    "effect_class": action.effect_class,
                                    "input": action.params,
                                    "env_lease_epoch": env_bond.lease_epoch()
                                }),
                                is_user_input: false,
                                created_at_ms: t_wal,
                            };
                            if self
                                .commit_with_steering_refresh(
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &[wal_use],
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: None,
                                        next_consumed_input_seq: Some(consumed_input_seq),
                                        next_phase: "running".to_string(),
                                        next_ready_kind: "none".to_string(),
                                        next_wake_at_ms: None,
                                        next_open_calls_count: 1,
                                        next_active_turn_id: Some(turn_id.clone()),
                                        now_ms: t_wal,
                                    },
                                )
                                .await
                                .is_err()
                            {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                        }

                        let obs = tokio::select! {
                            biased;
                            int_seq = wait_for_user_interrupt(
                                &self.storage,
                                key,
                                &mut interrupt_rx,
                                turn_interrupt_floor,
                            ) => {
                                consumed_input_seq = consumed_input_seq.max(int_seq);
                                interrupted_by_seq = Some(int_seq);
                                if is_mutating {
                                    // Close WAL open call as Ambiguous before settling interrupted
                                    let t_int = self.now_ms();
                                    let obs = Observation::Ambiguous {
                                        action_id: action.id.clone(),
                                        reason: format!("interrupted by user.interrupt@{int_seq} while pragmatic tool was in-flight"),
                                    };
                                    let int_res = NewEventInput {
                                        event_id: self.next_ev_id("tr"),
                                        event_type: "agent.tool_result".to_string(),
                                        dedupe_key: Some(format!("res:{}", action.id)),
                                        payload: serde_json::json!({
                                            "call_id": action.id,
                                            "name": action.kind,
                                            "observation": serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null),
                                            "interrupted": true,
                                        }),
                                        is_user_input: false,
                                        created_at_ms: t_int,
                                    };
                                    let _ = self
                                        .commit_with_steering_refresh(
                                            key,
                                            epoch,
                                            &mut applied_seq,
                                            &mut cached_events,
                                            &[int_res],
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
                                                now_ms: t_int,
                                            },
                                        )
                                        .await;
                                }
                                break 'step_loop;
                            }
                            _ = wait_lease_lost(&mut lease_lost_rx) => {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                            obs = self.execute_env_action_with_prefetch(key, &env_bond, &action) => obs,
                        };
                        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
                        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
                        let t_now = self.now_ms();
                        let batch = if is_mutating {
                            vec![NewEventInput {
                                event_id: self.next_ev_id("tr"),
                                event_type: "agent.tool_result".to_string(),
                                dedupe_key: Some(format!("res:{}", action.id)),
                                payload: serde_json::json!({
                                    "call_id": action.id,
                                    "name": action.kind,
                                    "observation": obs_json
                                }),
                                is_user_input: false,
                                created_at_ms: t_now,
                            }]
                        } else {
                            vec![
                                NewEventInput {
                                    event_id: self.next_ev_id("tu"),
                                    event_type: "agent.tool_use".to_string(),
                                    dedupe_key: None,
                                    payload: serde_json::json!({
                                        "call_id": action.id,
                                        "name": action.kind,
                                        "effect_class": action.effect_class,
                                        "input": action.params,
                                        "env_lease_epoch": env_bond.lease_epoch()
                                    }),
                                    is_user_input: false,
                                    created_at_ms: t_now,
                                },
                                NewEventInput {
                                    event_id: self.next_ev_id("tr"),
                                    event_type: "agent.tool_result".to_string(),
                                    dedupe_key: Some(format!("res:{}", action.id)),
                                    payload: serde_json::json!({
                                        "call_id": action.id,
                                        "name": action.kind,
                                        "observation": obs_json
                                    }),
                                    is_user_input: false,
                                    created_at_ms: t_now,
                                },
                            ]
                        };
                        let batch_len = batch.len() as u64;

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
                                    next_calls_settled_seq: Some(seq + batch_len),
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
                            break;
                        }
                    }
                    StatelessTransition::DispatchBundle { actions, dag, .. } => {
                        let all_delegation = !actions.is_empty()
                            && actions.iter().all(|a| is_delegation_action_kind(&a.kind));
                        let all_mcp = !actions.is_empty()
                            && actions.iter().all(|a| a.kind == "mcp_call");
                        if all_delegation {
                            let outcome = self
                                .execute_delegation_batch(
                                    key,
                                    epoch,
                                    &turn_id,
                                    parent_depth,
                                    parent_shield,
                                    episode.budget,
                                    &descriptor,
                                    &delegation_cfg,
                                    &env_bond,
                                    &effective_compaction,
                                    session_memory_store_id.as_deref(),
                                    &actions,
                                    &mut applied_seq,
                                    &mut consumed_input_seq,
                                    &mut cached_events,
                                    &mut interrupt_rx,
                                    turn_interrupt_floor,
                                    &mut lease_lost_rx,
                                )
                                .await;
                            match outcome {
                                DelegationBatchStatus::Completed => {}
                                DelegationBatchStatus::Interrupted(int_seq) => {
                                    consumed_input_seq = consumed_input_seq.max(int_seq);
                                    interrupted_by_seq = Some(int_seq);
                                    break 'step_loop;
                                }
                                DelegationBatchStatus::LeaseLost => {
                                    let _ = env_bond.release_and_tombstone();
                                    return;
                                }
                            }
                        } else if all_mcp {
                            // External MCP bundle: 1 batched CAS (`open_calls_count = N`),
                            // parallel EventLog Pull execution by McpBondWorker, hot-wait -> Cold Hibernation.
                            let doorbell_rx = self
                                .doorbell
                                .subscribe(&key.workspace_id, &key.session_id)
                                .await;
                            let t_call = self.now_ms();
                            let mut use_evs = Vec::with_capacity(actions.len());
                            let mut call_ids = Vec::with_capacity(actions.len());
                            let mut routes = BTreeSet::new();
                            let mut meta_by_id: BTreeMap<String, (String, String)> =
                                BTreeMap::new();

                            for (idx, action) in actions.iter().enumerate() {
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
                                    .map(str::to_string)
                                    .or_else(|| mcp_ctx.server_routes.get(&server_name).cloned())
                                    .unwrap_or_else(|| "cloud".to_string());
                                let arguments = action
                                    .params
                                    .get("arguments")
                                    .cloned()
                                    .unwrap_or_else(|| serde_json::json!({}));
                                let node = &dag.nodes[idx];
                                routes.insert(route.clone());
                                call_ids.push(action.id.clone());
                                meta_by_id.insert(
                                    action.id.clone(),
                                    (server_name.clone(), tool_name.clone()),
                                );
                                let mut payload = serde_json::json!({
                                    "call_id": action.id,
                                    "server_name": server_name,
                                    "tool_name": tool_name,
                                    "route": route,
                                    "arguments": arguments,
                                    "effect_class": action.effect_class,
                                    "scoreboard": {
                                        "index": node.index,
                                        "depends_on_mask": node.depends_on_mask,
                                        "scope": node.scope,
                                    }
                                });
                                if let Some(ann) = action.params.get("annotations") {
                                    payload["annotations"] = ann.clone();
                                }
                                use_evs.push(NewEventInput {
                                    event_id: self.next_ev_id("mcp_use"),
                                    event_type: "agent.mcp_tool_use".to_string(),
                                    dedupe_key: None,
                                    payload,
                                    is_user_input: false,
                                    created_at_ms: t_call,
                                });
                            }
                            let open_count = use_evs.len() as u64;
                            if self
                                .commit_with_steering_refresh(
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &use_evs,
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: None,
                                        next_consumed_input_seq: Some(consumed_input_seq),
                                        next_phase: "waiting_tools".to_string(),
                                        next_ready_kind: "none".to_string(),
                                        next_wake_at_ms: None,
                                        next_open_calls_count: open_count,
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

                            if let Some(mcp_port) = &self.mcp_port {
                                for r in routes {
                                    mcp_port
                                        .bump_call_demand(
                                            &key.workspace_id,
                                            &key.session_id,
                                            &r,
                                            t_call,
                                        )
                                        .await;
                                }
                                self.mcp_wake.notify_one();
                            }

                            let Ok(mut arrived_map) = self
                                .hot_wait_for_external_results_batch(
                                    key,
                                    &call_ids,
                                    wait_after_seq,
                                    doorbell_rx,
                                    &mut lease_lost_rx,
                                )
                                .await
                            else {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            };

                            if arrived_map.len() < call_ids.len() {
                                let remaining = (call_ids.len() - arrived_map.len()) as u64;
                                for _ in 0..3 {
                                    match self
                                        .storage
                                        .park_thread_for_calls(
                                            key,
                                            &self.config.owner_id,
                                            epoch,
                                            applied_seq,
                                            consumed_input_seq,
                                            remaining,
                                            self.now_ms(),
                                        )
                                        .await
                                    {
                                        Ok(_) => {
                                            let _ = env_bond.release_and_tombstone();
                                            return;
                                        }
                                        Err(StorageError::CasConflict { .. }) => {
                                            if let Ok(delta) = self
                                                .storage
                                                .list_thread_events(key, wait_after_seq)
                                                .await
                                            {
                                                for ev in delta {
                                                    if is_external_result_event(&ev.event_type)
                                                        && let Some(cid) = ev
                                                            .payload
                                                            .get("call_id")
                                                            .and_then(|v| v.as_str())
                                                    {
                                                        arrived_map
                                                            .entry(cid.to_string())
                                                            .or_insert_with(|| ev.clone());
                                                    }
                                                    if ev.thread_seq
                                                        > cached_events
                                                            .last()
                                                            .map_or(0, |e| e.thread_seq)
                                                    {
                                                        cached_events.push(ev);
                                                    }
                                                }
                                            }
                                            if let Ok(fresh) = self.storage.read_head(key).await {
                                                applied_seq = fresh.applied_seq;
                                            } else {
                                                let _ = env_bond.release_and_tombstone();
                                                return;
                                            }
                                            if arrived_map.len() == call_ids.len() {
                                                break;
                                            }
                                        }
                                        Err(_) => {
                                            let _ = env_bond.release_and_tombstone();
                                            return;
                                        }
                                    }
                                }
                            }

                            if arrived_map.len() < call_ids.len() {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                            if let Ok(fresh) = self.storage.read_head(key).await {
                                if let Ok(delta) =
                                    self.storage.list_thread_events(key, applied_seq).await
                                {
                                    for ev in delta {
                                        if ev.thread_seq
                                            > cached_events.last().map_or(0, |e| e.thread_seq)
                                        {
                                            cached_events.push(ev);
                                        }
                                    }
                                }
                                applied_seq = fresh.applied_seq;
                            }

                            let t_res = self.now_ms();
                            let mut agent_res_evs = Vec::with_capacity(call_ids.len());
                            let mut any_ambiguous = false;
                            for cid in &call_ids {
                                let Some(res_ev) = arrived_map.get(cid) else {
                                    continue;
                                };
                                consumed_input_seq = consumed_input_seq.max(res_ev.thread_seq);
                                let (srv, tool) =
                                    meta_by_id.get(cid).cloned().unwrap_or_default();
                                let obs = external_result_to_observation(cid, &res_ev.payload);
                                if matches!(obs, Observation::Ambiguous { .. }) {
                                    any_ambiguous = true;
                                }
                                let obs_json =
                                    serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
                                agent_res_evs.push(NewEventInput {
                                    event_id: self.next_ev_id("mcp_res"),
                                    event_type: "agent.mcp_tool_result".to_string(),
                                    dedupe_key: Some(format!("agent_mcp_res:{cid}")),
                                    payload: serde_json::json!({
                                        "call_id": cid,
                                        "server_name": srv,
                                        "tool_name": tool,
                                        "observation": obs_json
                                    }),
                                    is_user_input: false,
                                    created_at_ms: t_res,
                                });
                            }
                            let res_len = agent_res_evs.len() as u64;
                            if self
                                .commit_with_steering_refresh(
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &agent_res_evs,
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: Some(seq + res_len),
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
                            if any_ambiguous {
                                break;
                            }
                        } else {
                            // Local Environment / Scoreboard DAG bundle: true critical-path concurrent
                            // execution (`u64` Scoreboard + `PrefetchStagingPort` + opt-in Ring 4 `hS`).
                            // Issue #775 / INV-S2: when any action is Pragmatic/ExternalMutating, WAL-commit
                            // all `agent.tool_use` entries BEFORE dispatching execution!
                            let has_mutating = actions
                                .iter()
                                .any(|a| a.effect_class != ActionEffectClass::Epistemic);
                            if has_mutating && !actions.is_empty() {
                                let t_wal = self.now_ms();
                                let mut wal_uses = Vec::with_capacity(actions.len());
                                for (idx, action) in actions.iter().enumerate() {
                                    let node = &dag.nodes[idx];
                                    wal_uses.push(NewEventInput {
                                        event_id: self.next_ev_id("tu"),
                                        event_type: "agent.tool_use".to_string(),
                                        dedupe_key: None,
                                        payload: serde_json::json!({
                                            "call_id": action.id,
                                            "name": action.kind,
                                            "effect_class": action.effect_class,
                                            "input": action.params,
                                            "env_lease_epoch": env_bond.lease_epoch(),
                                            "scoreboard": {
                                                "index": node.index,
                                                "depends_on_mask": node.depends_on_mask,
                                            }
                                        }),
                                        is_user_input: false,
                                        created_at_ms: t_wal,
                                    });
                                }
                                let open_n = wal_uses.len() as u64;
                                if self
                                    .commit_with_steering_refresh(
                                        key,
                                        epoch,
                                        &mut applied_seq,
                                        &mut cached_events,
                                        &wal_uses,
                                        |seq| ThreadHeadPatch {
                                            expected_applied_seq: seq,
                                            next_settled_seq: None,
                                            next_calls_settled_seq: None,
                                            next_consumed_input_seq: Some(consumed_input_seq),
                                            next_phase: "running".to_string(),
                                            next_ready_kind: "none".to_string(),
                                            next_wake_at_ms: None,
                                            next_open_calls_count: open_n,
                                            next_active_turn_id: Some(turn_id.clone()),
                                            now_ms: t_wal,
                                        },
                                    )
                                    .await
                                    .is_err()
                                {
                                    let _ = env_bond.release_and_tombstone();
                                    return;
                                }
                            }

                            let executed = tokio::select! {
                                biased;
                                int_seq = wait_for_user_interrupt(
                                    &self.storage,
                                    key,
                                    &mut interrupt_rx,
                                    turn_interrupt_floor,
                                ) => {
                                    consumed_input_seq = consumed_input_seq.max(int_seq);
                                    interrupted_by_seq = Some(int_seq);
                                    if has_mutating && !actions.is_empty() {
                                        let t_int = self.now_ms();
                                        let int_res: Vec<NewEventInput> = actions
                                            .iter()
                                            .map(|action| {
                                                let obs = Observation::Ambiguous {
                                                    action_id: action.id.clone(),
                                                    reason: format!("interrupted by user.interrupt@{int_seq} while pragmatic bundle was in-flight"),
                                                };
                                                NewEventInput {
                                                    event_id: self.next_ev_id("tr"),
                                                    event_type: "agent.tool_result".to_string(),
                                                    dedupe_key: Some(format!("res:{}", action.id)),
                                                    payload: serde_json::json!({
                                                        "call_id": action.id,
                                                        "name": action.kind,
                                                        "observation": serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null),
                                                        "interrupted": true,
                                                    }),
                                                    is_user_input: false,
                                                    created_at_ms: t_int,
                                                }
                                            })
                                            .collect();
                                        let int_len = int_res.len() as u64;
                                        let _ = self
                                            .commit_with_steering_refresh(
                                                key,
                                                epoch,
                                                &mut applied_seq,
                                                &mut cached_events,
                                                &int_res,
                                                |seq| ThreadHeadPatch {
                                                    expected_applied_seq: seq,
                                                    next_settled_seq: None,
                                                    next_calls_settled_seq: Some(seq + int_len),
                                                    next_consumed_input_seq: Some(consumed_input_seq),
                                                    next_phase: "running".to_string(),
                                                    next_ready_kind: "none".to_string(),
                                                    next_wake_at_ms: None,
                                                    next_open_calls_count: 0,
                                                    next_active_turn_id: Some(turn_id.clone()),
                                                    now_ms: t_int,
                                                },
                                            )
                                            .await;
                                    }
                                    break 'step_loop;
                                }
                                _ = wait_lease_lost(&mut lease_lost_rx) => {
                                    let _ = env_bond.release_and_tombstone();
                                    return;
                                }
                                res = self.execute_local_scoreboard_bundle(
                                    key,
                                    &env_bond,
                                    &mut mcp_ctx,
                                    &actions,
                                    &dag,
                                ) => res,
                            };

                            let t_now = self.now_ms();
                            let mut batch = Vec::with_capacity(if has_mutating {
                                executed.len()
                            } else {
                                executed.len() * 2
                            });
                            let mut any_ambiguous = false;
                            for (idx, obs) in executed {
                                let action = &actions[idx];
                                if matches!(obs, Observation::Ambiguous { .. }) {
                                    any_ambiguous = true;
                                }
                                let obs_json =
                                    serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
                                if !has_mutating {
                                    let node = &dag.nodes[idx];
                                    batch.push(NewEventInput {
                                        event_id: self.next_ev_id("tu"),
                                        event_type: "agent.tool_use".to_string(),
                                        dedupe_key: None,
                                        payload: serde_json::json!({
                                            "call_id": action.id,
                                            "name": action.kind,
                                            "effect_class": action.effect_class,
                                            "input": action.params,
                                            "env_lease_epoch": env_bond.lease_epoch(),
                                            "scoreboard": {
                                                "index": node.index,
                                                "depends_on_mask": node.depends_on_mask,
                                            }
                                        }),
                                        is_user_input: false,
                                        created_at_ms: t_now,
                                    });
                                }
                                batch.push(NewEventInput {
                                    event_id: self.next_ev_id("tr"),
                                    event_type: "agent.tool_result".to_string(),
                                    dedupe_key: Some(format!("res:{}", action.id)),
                                    payload: serde_json::json!({
                                        "call_id": action.id,
                                        "name": action.kind,
                                        "observation": obs_json
                                    }),
                                    is_user_input: false,
                                    created_at_ms: t_now,
                                });
                            }

                            let batch_len = batch.len() as u64;
                            if batch_len > 0
                                && self
                                    .commit_with_steering_refresh(
                                        key,
                                        epoch,
                                        &mut applied_seq,
                                        &mut cached_events,
                                        &batch,
                                        |seq| ThreadHeadPatch {
                                            expected_applied_seq: seq,
                                            next_settled_seq: None,
                                            next_calls_settled_seq: Some(seq + batch_len),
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
                            if any_ambiguous {
                                break;
                            }
                        }
                    }
                    StatelessTransition::Complete {
                        output,
                        next_episode,
                        ..
                    } => {
                        let t_now = self.now_ms();
                        let mut final_batch = Vec::with_capacity(3);
                        if thinking_preview_started {
                            final_batch.push(NewEventInput {
                                event_id: preview_thinking_id.clone(),
                                event_type: "agent.thinking".to_string(),
                                dedupe_key: None,
                                payload: serde_json::json!({
                                    "model_request_start_id": request_start_id,
                                    "epoch": epoch,
                                }),
                                is_user_input: false,
                                created_at_ms: t_now,
                            });
                        }
                        // Exact CMA ID correlation: reuse `preview_msg_id` so clients atomically
                        // replace & seal in-flight `event_start`/`event_delta` previews (#585).
                        final_batch.push(NewEventInput {
                            event_id: preview_msg_id.clone(),
                            event_type: "agent.message".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "content": output,
                                "model_request_start_id": request_start_id,
                                "sandbox_root": env_bond.root_display(),
                                "env_lease_epoch": env_bond.lease_epoch(),
                                "budget_spent_steps": next_episode.budget.spent_steps,
                                "resumed_epoch": epoch,
                                "epoch": epoch,
                                "owner_id": self.config.owner_id
                            }),
                            is_user_input: false,
                            created_at_ms: t_now,
                        });
                        final_batch.push(NewEventInput {
                            event_id: self.next_ev_id("mreq_end"),
                            event_type: "span.model_request_end".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "model_request_start_id": request_start_id,
                                "is_error": false,
                                "model_usage": model_usage_json,
                                "epoch": epoch,
                            }),
                            is_user_input: false,
                            created_at_ms: t_now,
                        });
                        let batch_len = final_batch.len() as u64;
                        if self
                            .commit_with_steering_refresh(
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &final_batch,
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: Some(seq + batch_len),
                                    next_consumed_input_seq: Some(consumed_input_seq),
                                    next_phase: "running".to_string(),
                                    next_ready_kind: "none".to_string(),
                                    next_wake_at_ms: None,
                                    next_open_calls_count: 0,
                                    next_active_turn_id: Some(turn_id.clone()),
                                    now_ms: t_now,
                                },
                            )
                            .await
                            .is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }

                        // Goal-Conditioned Outcome Evaluation Gate (`INV-S16` / `INV-L14`):
                        // When an active `user.define_outcome` exists on the primary thread,
                        // intercept `Terminate` and run the independent ReadOnly Grader on an
                        // isolated child thread sharing the same `env_bond` (zero mutation,
                        // zero double-billing, fenced lease authority).
                        if parent_depth == 0
                            && let Some(active_outcome) =
                                extract_active_outcome_from_events(&cached_events)
                        {
                            match self
                                .evaluate_active_outcome(
                                    key,
                                    epoch,
                                    &turn_id,
                                    &active_outcome,
                                    &descriptor,
                                    &agent_spec,
                                    &env_bond,
                                    &effective_compaction,
                                    session_memory_store_id.as_deref(),
                                    next_episode.budget,
                                    &mut applied_seq,
                                    &mut consumed_input_seq,
                                    &mut cached_events,
                                    &mut interrupt_rx,
                                    turn_interrupt_floor,
                                    &mut lease_lost_rx,
                                )
                                .await
                            {
                                OutcomeEvalFlow::ContinueRevision => {
                                    continue 'step_loop;
                                }
                                OutcomeEvalFlow::Settled => {
                                    break 'step_loop;
                                }
                                OutcomeEvalFlow::Interrupted(int_seq) => {
                                    consumed_input_seq = consumed_input_seq.max(int_seq);
                                    interrupted_by_seq = Some(int_seq);
                                    break 'step_loop;
                                }
                                OutcomeEvalFlow::LeaseLost => {
                                    let _ = env_bond.release_and_tombstone();
                                    return;
                                }
                            }
                        }
                        break;
                    }
                    StatelessTransition::Halt { violation, .. } => {
                        let _ = env_bond.release_and_tombstone();
                        self.emit_terminal_error_with_span(
                            key,
                            &mut applied_seq,
                            consumed_input_seq,
                            epoch,
                            Some(&request_start_id),
                            &violation.to_string(),
                        )
                        .await;
                        return;
                    }
                    StatelessTransition::Suspend { .. }
                    | StatelessTransition::ActivateOption { .. } => {
                        break;
                    }
                }
            }
        }

        if *lease_lost_rx.borrow() {
            let _ = env_bond.release_and_tombstone();
            return;
        }

        // 5. Release & Tombstone Environment Bond (verified via ILVM), emit idle, settle via CAS #5
        let _ = env_bond.release_and_tombstone();
        let t_idle = self.now_ms();
        let idle_payload = if let Some(int_seq) = interrupted_by_seq {
            consumed_input_seq = consumed_input_seq.max(int_seq);
            serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "owner_id": self.config.owner_id,
                "env_state": env_bond.lease_state_label(),
                "stop_reason": "interrupted",
                "interrupted_by_seq": int_seq,
            })
        } else {
            serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "owner_id": self.config.owner_id,
                "env_state": env_bond.lease_state_label(),
                "stop_reason": "end_turn",
            })
        };
        let idle_ev = NewEventInput {
            event_id: self.next_ev_id("idle"),
            event_type: "session.status_idle".to_string(),
            dedupe_key: None,
            payload: idle_payload,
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
        let mut settled_head: Option<SessionThreadHead> = None;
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
                Ok(h) => {
                    settled_head = Some(h);
                    break;
                }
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

        // 6. Opt-in `HybridAsync` ONLY: spawn non-blocking background draft precomputation into
        // `kv_entries` once settled context crosses `soft_context_chars` (`SyncOnly` / `Disabled`
        // spawn ZERO background tasks and incur ZERO speculative summary tokens!).
        if effective_compaction.mode == CompactionMode::HybridAsync
            && let Some(ref sh) = settled_head
        {
            self.maybe_spawn_async_compaction_draft(key, sh, &cached_events, &effective_compaction)
                .await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn commit_compaction_with_retry(
        &self,
        key: &ThreadKey,
        epoch: u64,
        base_seq: &mut u64,
        applied_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        from_base_seq: u64,
        through_seq: u64,
        compacted_events: usize,
        summary: String,
        mode_tag: &str,
    ) -> Result<(), StorageError> {
        let t_now = self.now_ms();
        // Embed deterministic `CompactionCheckpoint` inside `session.compaction` so offloading
        // or deleting compacted history (`<= base_seq`) never resets cumulative session budget
        // or window metadata.
        let prior_cp = extract_latest_compaction_checkpoint(cached_events).unwrap_or_default();
        let slice_steps = cached_events
            .iter()
            .filter(|e| {
                e.thread_seq > from_base_seq
                    && e.thread_seq <= through_seq
                    && matches!(
                        e.event_type.as_str(),
                        "agent.tool_result" | "agent.mcp_tool_result" | "agent.tool_ambiguous"
                    )
            })
            .count() as u64;
        let checkpoint = CompactionCheckpoint {
            cumulative_spent_steps: prior_cp.cumulative_spent_steps.saturating_add(slice_steps),
            cumulative_spent_cost_picodollars: prior_cp.cumulative_spent_cost_picodollars,
            mcp_window_gen: prior_cp.mcp_window_gen.max(1).saturating_add(1),
            active_options: prior_cp.active_options,
        };
        let cmp_ev = NewEventInput {
            event_id: self.next_ev_id("cmp"),
            event_type: "session.compaction".to_string(),
            dedupe_key: Some(format!("cmp:{from_base_seq}:{through_seq}")),
            payload: serde_json::json!({
                "from_base_seq": from_base_seq,
                "compacted_through_seq": through_seq,
                "compacted_events": compacted_events,
                "mode": mode_tag,
                "summary": summary,
                "checkpoint": checkpoint,
            }),
            is_user_input: false,
            created_at_ms: t_now,
        };
        for _ in 0..3 {
            match self
                .storage
                .commit_compaction_cutover(
                    key,
                    &self.config.owner_id,
                    epoch,
                    *applied_seq,
                    from_base_seq,
                    through_seq,
                    &cmp_ev,
                    t_now,
                )
                .await
            {
                Ok((next_head, committed)) => {
                    *base_seq = next_head.base_seq;
                    *applied_seq = next_head.applied_seq;
                    cached_events.push(committed.clone());
                    self.doorbell.publish(&[committed]).await;
                    // Best-effort post-compaction Active Partial Offload (`archived_seq <= base_seq`):
                    // immediately offloads settled compacted prefix to S3/R2/LocalFS and GCs hot SQL
                    // while keeping the active inference window `(base_seq, applied_seq]` 100% hot!
                    if self.config.auto_offload_on_compaction
                        && next_head.base_seq > next_head.archived_seq
                        && let Some(tiering) = self.tiering_service()
                    {
                        let _ = tiering.offload_active_prefix(key, self.now_ms()).await;
                    }
                    return Ok(());
                }
                Err(StorageError::CasConflict { .. }) => {
                    let prev = *applied_seq;
                    let fresh = self.storage.read_head(key).await?;
                    if fresh.base_seq != from_base_seq
                        || fresh.open_calls_count > 0
                        || through_seq > fresh.settled_seq.min(fresh.calls_settled_seq)
                    {
                        return Err(StorageError::CasConflict {
                            entity: "session_threads",
                            detail: "compaction cutover preconditions shifted during steering retry"
                                .to_string(),
                        });
                    }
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
            detail: "compaction cutover exhausted CAS retries".to_string(),
        })
    }

    async fn maybe_spawn_async_compaction_draft(
        &self,
        key: &ThreadKey,
        settled_head: &SessionThreadHead,
        cached_events: &[SessionEventRecord],
        policy: &CompactionPolicy,
    ) {
        if settled_head.open_calls_count > 0
            || has_unreconciled_ambiguous_in_events(cached_events, settled_head.base_seq)
        {
            return;
        }
        let (prior_summary, active_events) =
            slice_events_for_active_window(cached_events, settled_head.base_seq);
        let window_chars = estimate_window_chars(prior_summary.as_deref(), &active_events);
        if window_chars < policy.soft_context_chars {
            return;
        }
        let Some(through_seq) = find_safe_compaction_cut_seq(
            cached_events,
            settled_head.base_seq,
            settled_head.settled_seq,
            settled_head.calls_settled_seq,
            settled_head.open_calls_count,
            false,
            policy.keep_recent_events,
        ) else {
            return;
        };

        let kv_key = compaction_draft_kv_key(&key.workspace_id, &key.session_id, &key.thread_id);
        let now = self.now_ms();
        if let Ok(Some(existing)) = self
            .storage
            .get_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key, now)
            .await
            && let Ok(d) = serde_json::from_value::<CompactionDraft>(existing)
            && d.from_base_seq == settled_head.base_seq
            && d.through_seq >= through_seq
        {
            return;
        }

        let from_base_seq = settled_head.base_seq;
        let slice: Vec<SessionEventRecord> = cached_events
            .iter()
            .filter(|e| {
                e.thread_seq > from_base_seq
                    && e.thread_seq <= through_seq
                    && e.event_type != "session.compaction"
            })
            .cloned()
            .collect();
        if slice.is_empty() {
            return;
        }

        let storage = Arc::clone(&self.storage);
        let summarizer = Arc::clone(&self.compaction_summarizer);
        let draft_ttl_ms = policy.draft_ttl_ms;
        tokio::spawn(async move {
            let summary = match summarizer.summarize(&slice, prior_summary.as_deref()).await {
                Ok(s) => s,
                Err(_) => build_deterministic_compaction_summary(&slice, prior_summary.as_deref()),
            };
            let created_at_ms = now_ms_raw();
            let draft = CompactionDraft {
                from_base_seq,
                through_seq,
                compacted_events: slice.len(),
                summary,
                created_at_ms,
            };
            if let Ok(val) = serde_json::to_value(&draft) {
                let _ = storage
                    .put_kv(
                        COMPACTION_DRAFT_KV_NAMESPACE,
                        &kv_key,
                        &val,
                        created_at_ms + draft_ttl_ms,
                    )
                    .await;
            }
        });
    }

    async fn execute_memory_tool_action(
        &self,
        key: &ThreadKey,
        memory_store_id: Option<&str>,
        action: &Action,
    ) -> Observation {
        let Some(store_id) = memory_store_id else {
            return Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({
                    "ok": false,
                    "error": "no memory_store_id configured on this session"
                }),
                cost_picodollars: 0,
            };
        };
        let payload = match action.kind.as_str() {
            "memory_list" => match self.storage.list_memories(&key.workspace_id, store_id).await {
                Ok(items) => serde_json::json!({ "ok": true, "store_id": store_id, "memories": items }),
                Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
            },
            "memory_read" => {
                let raw_path = action.params.get("path").and_then(|v| v.as_str()).unwrap_or("");
                match normalize_memory_path(raw_path) {
                    Err(e) => serde_json::json!({ "ok": false, "error": e }),
                    Ok(path) => match self
                        .storage
                        .get_memory_by_path(&key.workspace_id, store_id, &path)
                        .await
                    {
                        Ok(Some((mem, head_ver))) => serde_json::json!({
                            "ok": true,
                            "memory": mem,
                            "content": head_ver.as_ref().and_then(|v| v.inline_content.clone()),
                            "redacted_at_ms": head_ver.as_ref().and_then(|v| v.redacted_at_ms),
                            "version_id": head_ver.as_ref().map(|v| v.version_id.clone()),
                        }),
                        Ok(None) => serde_json::json!({ "ok": false, "error": "not_found", "path": path }),
                        Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
                    },
                }
            }
            "memory_write" => {
                let raw_path = action.params.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let content = action
                    .params
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let expected_version = action
                    .params
                    .get("expected_version")
                    .and_then(|v| v.as_u64());
                match normalize_memory_path(raw_path) {
                    Err(e) => serde_json::json!({ "ok": false, "error": e }),
                    Ok(path) => {
                        let _ = verify_memory_audit_rv(MemoryAuditOp::WriteVersion);
                        let mut h = Sha256::new();
                        h.update(content.as_bytes());
                        let sha = hex::encode(h.finalize());
                        let mem_id = self.next_ev_id("mem");
                        let ver_id = self.next_ev_id("mver");
                        match self
                            .storage
                            .write_memory_cas(
                                &key.workspace_id,
                                store_id,
                                &mem_id,
                                &path,
                                expected_version,
                                &ver_id,
                                content,
                                &sha,
                                self.now_ms(),
                            )
                            .await
                        {
                            Ok((mem, ver)) => serde_json::json!({
                                "ok": true,
                                "memory": mem,
                                "version_id": ver.version_id
                            }),
                            Err(StorageError::CasConflict { detail, .. }) => serde_json::json!({
                                "ok": false,
                                "error": "cas_conflict",
                                "detail": detail
                            }),
                            Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
                        }
                    }
                }
            }
            _ => serde_json::json!({ "ok": false, "error": "unsupported memory action" }),
        };
        Observation::Deterministic {
            action_id: action.id.clone(),
            payload,
            cost_picodollars: 0,
        }
    }

    async fn execute_env_action_with_prefetch(
        &self,
        key: &ThreadKey,
        env_bond: &Arc<dyn EnvironmentSession>,
        action: &Action,
    ) -> Observation {
        execute_env_action_with_prefetch_shared(
            key,
            env_bond,
            &self.prefetch,
            action,
            self.config.command_timeout,
            self.config.enable_speculative_prefetch,
        )
        .await
    }

    async fn execute_local_scoreboard_bundle(
        &self,
        key: &ThreadKey,
        env_bond: &Arc<dyn EnvironmentSession>,
        mcp_ctx: &mut McpCatalogSnapshot,
        actions: &[Action],
        dag: &ScoreboardDag,
    ) -> Vec<(usize, Observation)> {
        // Optional Ring 4 (`hS`) opt-in fast path for opaque serialized multi-bash batches:
        // zero overhead when disabled (returns `None` immediately).
        let all_serialized_bash = actions.len() > 1
            && actions.iter().all(|a| a.kind == "bash")
            && dag.nodes.iter().skip(1).all(|n| n.depends_on_mask != 0);
        if all_serialized_bash
            && let Some(spec_obs) = env_bond
                .try_execute_speculative_bash_batch(actions, self.config.command_timeout)
                .await
        {
            self.prefetch
                .bump_write_epoch(&key.workspace_id, &key.session_id)
                .await;
            return spec_obs.into_iter().enumerate().collect();
        }

        let max_conc = self.config.max_tool_concurrency.max(1);
        let mut results: BTreeMap<usize, Observation> = BTreeMap::new();

        for chunk in 0..dag.chunk_count {
            let mut completed_mask = 0u64;
            let mut in_flight_mask = 0u64;
            let mut aborted_mask = 0u64;
            let mut join_set: JoinSet<(usize, u8, Observation)> = JoinSet::new();

            loop {
                // 1. Launch every newly ready action up to `max_conc` (true critical-path Scoreboard!).
                let ready =
                    dag.ready_indices_in_chunk(chunk, completed_mask, in_flight_mask, aborted_mask);
                for idx in ready {
                    let action = &actions[idx];
                    let local_bit = dag.nodes[idx].local_bit;
                    if action.kind == "tool_search" {
                        // `tool_search` is `ExclusiveEpoch`, so `join_set` is empty when it becomes ready.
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
                        let unlocked = self
                            .mcp_port
                            .as_ref()
                            .map(|p| p.search_tools(mcp_ctx, query, limit))
                            .unwrap_or_default();
                        let obs = Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({
                                "query": query,
                                "matches": unlocked,
                                "activated_tools": mcp_ctx.activated_tools
                            }),
                            cost_picodollars: 0,
                        };
                        results.insert(idx, obs);
                        completed_mask |= 1u64 << local_bit;
                        continue;
                    }
                    if join_set.len() >= max_conc {
                        break;
                    }
                    in_flight_mask |= 1u64 << local_bit;
                    let key_c = key.clone();
                    let env_c = Arc::clone(env_bond);
                    let pf_c = Arc::clone(&self.prefetch);
                    let act_c = action.clone();
                    let timeout = self.config.command_timeout;
                    let enable_pf = self.config.enable_speculative_prefetch;
                    join_set.spawn(async move {
                        let obs = execute_env_action_with_prefetch_shared(
                            &key_c, &env_c, &pf_c, &act_c, timeout, enable_pf,
                        )
                        .await;
                        (idx, local_bit, obs)
                    });
                }

                // 2. Await first completion and immediately drain any co-finished siblings so newly
                //    unblocked critical-path dependents launch with zero extra turn delay!
                let Some(first) = join_set.join_next().await else {
                    if dag
                        .ready_indices_in_chunk(chunk, completed_mask, in_flight_mask, aborted_mask)
                        .is_empty()
                    {
                        break;
                    }
                    continue;
                };
                let mut done_batch = Vec::new();
                if let Ok(item) = first {
                    done_batch.push(item);
                }
                while let Some(next) = join_set.try_join_next() {
                    if let Ok(item) = next {
                        done_batch.push(item);
                    }
                }
                for (idx, local_bit, obs) in done_batch {
                    let bit = 1u64 << local_bit;
                    in_flight_mask &= !bit;
                    completed_mask |= bit;
                    if matches!(obs, Observation::Ambiguous { .. }) {
                        aborted_mask |= dag.post_ambiguous_abort_mask(chunk, local_bit);
                    }
                    results.insert(idx, obs);
                }
            }
        }

        // Canonical `call_id` order (`BTreeMap` ordered by original action index).
        results.into_iter().collect()
    }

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
        // Optional Northbound OSS-First Claim-Check: offload oversized tool results / messages to
        // OSS (Zstd) BEFORE Southbound DB CAS so hot SQL strictly holds compact window envelopes.
        let compact_events = if self.config.claim_check_threshold_bytes.is_some()
            && let Some(tiering) = self.tiering_service()
        {
            tiering.externalize_new_events(key, events).await?.0
        } else {
            events.to_vec()
        };

        for _ in 0..3 {
            let patch = build_patch(*applied_seq);
            match self
                .storage
                .commit_runner_events(key, &self.config.owner_id, epoch, &compact_events, &patch)
                .await
            {
                Ok((next_head, committed)) => {
                    *applied_seq = next_head.applied_seq;
                    cached_events.extend(committed.iter().cloned());
                    // Live SSE doorbell receives lossless payloads straight from RAM (0 extra OSS GETs).
                    let mut live_events = committed;
                    for ev in &mut live_events {
                        if let Some(orig) = events.iter().find(|r| r.event_id == ev.event_id) {
                            ev.payload = orig.payload.clone();
                        }
                    }
                    self.doorbell.publish(&live_events).await;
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

    async fn find_pending_interrupt_seq(
        &self,
        key: &ThreadKey,
        after_seq: u64,
        min_interrupt_seq: u64,
    ) -> Option<u64> {
        let evs = self
            .storage
            .list_thread_events(key, after_seq.min(min_interrupt_seq))
            .await
            .ok()?;
        evs.iter()
            .rev()
            .find(|e| e.event_type == "user.interrupt" && e.thread_seq > min_interrupt_seq)
            .map(|e| e.thread_seq)
    }

    async fn emit_terminal_error(
        &self,
        key: &ThreadKey,
        applied_seq: &mut u64,
        consumed_input_seq: u64,
        epoch: u64,
        message: &str,
    ) {
        self.emit_terminal_error_with_span(
            key,
            applied_seq,
            consumed_input_seq,
            epoch,
            None,
            message,
        )
        .await;
    }

    async fn emit_terminal_error_with_span(
        &self,
        key: &ThreadKey,
        applied_seq: &mut u64,
        consumed_input_seq: u64,
        epoch: u64,
        model_request_start_id: Option<&str>,
        message: &str,
    ) {
        let now = self.now_ms();
        let mut batch = Vec::with_capacity(2);
        if let Some(req_id) = model_request_start_id {
            batch.push(NewEventInput {
                event_id: self.next_ev_id("mreq_end"),
                event_type: "span.model_request_end".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "model_request_start_id": req_id,
                    "is_error": true,
                    "model_usage": {
                        "input_tokens": 0,
                        "output_tokens": 0,
                        "cache_read_input_tokens": 0,
                        "cache_creation_input_tokens": 0,
                    },
                    "epoch": epoch,
                }),
                is_user_input: false,
                created_at_ms: now,
            });
        }
        batch.push(NewEventInput {
            event_id: self.next_ev_id("err"),
            event_type: "session.error".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "message": message,
                "retry_status": { "type": "terminal" },
                "model_request_start_id": model_request_start_id,
                "epoch": epoch,
            }),
            is_user_input: false,
            created_at_ms: now,
        });
        let batch_len = batch.len() as u64;
        for _ in 0..4 {
            match self
                .storage
                .commit_runner_events(
                    key,
                    &self.config.owner_id,
                    epoch,
                    &batch,
                    &ThreadHeadPatch {
                        expected_applied_seq: *applied_seq,
                        next_settled_seq: None,
                        next_calls_settled_seq: Some(*applied_seq + batch_len),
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
                Ok((next_head, committed)) => {
                    *applied_seq = next_head.applied_seq;
                    self.doorbell.publish(&committed).await;
                    break;
                }
                Err(StorageError::CasConflict { .. }) => {
                    if let Ok(fresh) = self.storage.read_head(key).await {
                        *applied_seq = fresh.applied_seq;
                    } else {
                        break;
                    }
                }
                Err(_) => break,
            }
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

    /// Executes 1 or N parallel Multi-Thread Sub-Agent / Callable Agent delegations under
    /// `INV-S4` + `INV-S15` + `INV-L13`:
    /// - Enforces single-level depth (`parent_depth == 0`), Shield lattice monotonicity
    ///   (`child_shield <= parent_shield`), and additive Assume-Guarantee budget conservation
    ///   across all parallel children (`sum(child_budgets) <= parent.remaining_budget()`).
    /// - WAL-commits `agent.tool_use` + `session.thread_created` on the parent thread BEFORE
    ///   spawning concurrent child tasks on isolated `sthr_*` threads.
    /// - Propagates parent `user.interrupt` / lease loss to EVERY running child via a shared
    ///   cancellation channel and joins all children cleanly so zero orphan tasks remain.
    #[allow(clippy::too_many_arguments)]
    async fn execute_delegation_batch(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        parent_depth: u64,
        parent_shield: ShieldLevel,
        parent_budget: Budget,
        parent_descriptor: &ModelDescriptor,
        delegation_cfg: &DelegationConfig,
        env_bond: &Arc<dyn EnvironmentSession>,
        compaction_policy: &CompactionPolicy,
        memory_store_id: Option<&str>,
        actions: &[Action],
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        interrupt_rx: &mut tokio::sync::broadcast::Receiver<DoorbellFrame>,
        turn_interrupt_floor: u64,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> DelegationBatchStatus {
        struct AdmittedSpawn {
            idx: usize,
            action: Action,
            child_thread_id: String,
            agent_id: String,
            agent_name: String,
            task: String,
            descriptor: ModelDescriptor,
            child_shield: ShieldLevel,
            child_budget: Budget,
        }

        let t_wal = self.now_ms();
        let mut remaining_pool = parent_budget;
        let mut admitted: Vec<AdmittedSpawn> = Vec::new();
        let mut immediate_results: BTreeMap<usize, (Option<String>, Observation, bool)> =
            BTreeMap::new();
        let mut wal_events: Vec<NewEventInput> = Vec::with_capacity(actions.len() * 2);

        for (idx, action) in actions.iter().enumerate() {
            wal_events.push(NewEventInput {
                event_id: self.next_ev_id("tu"),
                event_type: "agent.tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "effect_class": action.effect_class,
                    "input": action.params,
                }),
                is_user_input: false,
                created_at_ms: t_wal,
            });

            let Some(target) = delegation_cfg.resolve_target(&action.kind) else {
                immediate_results.insert(
                    idx,
                    (
                        None,
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({
                                "ok": false,
                                "error": format!("delegation tool `{}` is not enabled on this agent", action.kind),
                            }),
                            cost_picodollars: 0,
                        },
                        false,
                    ),
                );
                continue;
            };

            let task = action
                .params
                .get("task")
                .or_else(|| action.params.get("prompt"))
                .or_else(|| action.params.get("message"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if task.is_empty() {
                immediate_results.insert(
                    idx,
                    (
                        None,
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({
                                "ok": false,
                                "error": "delegation task cannot be empty",
                            }),
                            cost_picodollars: 0,
                        },
                        false,
                    ),
                );
                continue;
            }

            let req_param_shield = action
                .params
                .get("shield_level")
                .and_then(|v| v.as_str())
                .and_then(parse_shield_level);
            let req_param_steps = action.params.get("max_steps").and_then(|v| v.as_u64());
            let req_param_cost = action
                .params
                .get("max_cost_picodollars")
                .and_then(|v| v.as_u64());

            let (agent_id, agent_name, child_desc, cfg_shield, cfg_steps, cfg_cost) = match target {
                DelegationTarget::General => (
                    GENERAL_SUBAGENT_AGENT_ID.to_string(),
                    "General Sub-Agent".to_string(),
                    parent_descriptor.clone(),
                    req_param_shield,
                    req_param_steps,
                    req_param_cost,
                ),
                DelegationTarget::Callable(c) => {
                    let resolved_desc = match self
                        .storage
                        .get_agent(&key.workspace_id, &c.agent_id)
                        .await
                        .ok()
                        .flatten()
                    {
                        Some(rec) => ModelDescriptor {
                            provider: rec.provider,
                            model: rec.model,
                            provider_config_id: None,
                        },
                        None => parent_descriptor.clone(),
                    };
                    (
                        c.agent_id,
                        c.name,
                        resolved_desc,
                        req_param_shield.or(c.shield_level),
                        req_param_steps.or(c.max_steps),
                        req_param_cost.or(c.max_cost_picodollars),
                    )
                }
            };

            let remaining_slots = (actions.len().saturating_sub(idx)).max(1) as u64;
            let default_steps_share = Some(
                (remaining_pool.remaining_steps() / remaining_slots)
                    .max(1)
                    .min(remaining_pool.remaining_steps())
                    .min(openma_core::pomdp::DEFAULT_SUBAGENT_MAX_STEPS),
            );
            let default_cost_share = Some(
                (remaining_pool.remaining_cost_picodollars() / remaining_slots)
                    .max(1)
                    .min(remaining_pool.remaining_cost_picodollars()),
            );

            let adm = match admit_subagent_delegation(
                parent_depth,
                parent_shield,
                remaining_pool,
                cfg_shield,
                cfg_steps.or(default_steps_share),
                cfg_cost.or(default_cost_share),
            ) {
                Ok(a) => a,
                Err(reason) => {
                    immediate_results.insert(
                        idx,
                        (
                            None,
                            Observation::Deterministic {
                                action_id: action.id.clone(),
                                payload: serde_json::json!({
                                    "ok": false,
                                    "error": reason,
                                }),
                                cost_picodollars: 0,
                            },
                            false,
                        ),
                    );
                    continue;
                }
            };

            // Deduct allocated budget from remaining pool so parallel siblings satisfy
            // Assume-Guarantee additive conservation (`sum(child_alloc) <= parent.remaining()`).
            remaining_pool.spent_steps = remaining_pool
                .spent_steps
                .saturating_add(adm.child_budget.max_steps);
            remaining_pool.spent_cost_picodollars = remaining_pool
                .spent_cost_picodollars
                .saturating_add(adm.child_budget.max_cost_picodollars);

            let safe_slug: String = action
                .id
                .chars()
                .map(|ch| {
                    if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                        ch
                    } else {
                        '_'
                    }
                })
                .collect();
            let child_thread_id = format!("sthr_{safe_slug}");
            let child_key = ThreadKey::new(&key.workspace_id, &key.session_id, &child_thread_id);
            let _ = self.storage.ensure_thread(&child_key, t_wal).await;

            wal_events.push(NewEventInput {
                event_id: self.next_ev_id("thrc"),
                event_type: "session.thread_created".to_string(),
                dedupe_key: Some(format!("thread_created:{child_thread_id}")),
                payload: serde_json::json!({
                    "child_thread_id": child_thread_id,
                    "parent_thread_id": key.thread_id,
                    "call_id": action.id,
                    "agent_id": agent_id,
                    "agent_name": agent_name,
                    "task": task,
                    "shield_level": shield_level_label(adm.child_shield),
                    "max_steps": adm.child_budget.max_steps,
                    "max_cost_picodollars": adm.child_budget.max_cost_picodollars,
                }),
                is_user_input: false,
                created_at_ms: t_wal,
            });

            admitted.push(AdmittedSpawn {
                idx,
                action: action.clone(),
                child_thread_id,
                agent_id,
                agent_name,
                task,
                descriptor: child_desc,
                child_shield: adm.child_shield,
                child_budget: adm.child_budget,
            });
        }

        // WAL-commit parent `agent.tool_use` + `session.thread_created` BEFORE launching children!
        let open_n = actions.len() as u64;
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                applied_seq,
                cached_events,
                &wal_events,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: open_n,
                    next_active_turn_id: Some(turn_id.to_string()),
                    now_ms: t_wal,
                },
            )
            .await
            .is_err()
        {
            return DelegationBatchStatus::LeaseLost;
        }

        // Spawn all admitted child sub-agents concurrently via JoinSet with shared cancellation!
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let mut join_set: JoinSet<(usize, String, Observation, bool)> = JoinSet::new();

        for spawn in admitted {
            let storage = self.storage.clone();
            let doorbell = self.doorbell.clone();
            let model_port = self.model_port.clone();
            let prefetch = self.prefetch.clone();
            let env_bond = env_bond.clone();
            let owner_id = format!("{}_sub_{}", self.config.owner_id, spawn.child_thread_id);
            let lease_ttl_ms = self.config.lease_ttl_ms;
            let command_timeout = self.config.command_timeout;
            let enable_prefetch = self.config.enable_speculative_prefetch;
            let policy = compaction_policy.clone();
            let mem_store_id = memory_store_id.map(str::to_string);
            let parent_key = key.clone();
            let mut child_cancel_rx = cancel_rx.clone();

            join_set.spawn(async move {
                let report = run_isolated_child_thread_episode(
                    storage,
                    doorbell,
                    model_port,
                    prefetch,
                    env_bond,
                    parent_key,
                    spawn.child_thread_id.clone(),
                    spawn.action.id.clone(),
                    spawn.agent_id,
                    spawn.agent_name,
                    spawn.task,
                    spawn.descriptor,
                    ChildThreadRole::SubAgent,
                    spawn.child_shield,
                    spawn.child_budget,
                    owner_id,
                    lease_ttl_ms,
                    command_timeout,
                    enable_prefetch,
                    policy,
                    mem_store_id,
                    &mut child_cancel_rx,
                )
                .await;
                (spawn.idx, spawn.child_thread_id, report.observation, report.interrupted)
            });
        }

        let mut interrupted_seq: Option<u64> = None;
        let mut lost_lease = false;

        while !join_set.is_empty() {
            tokio::select! {
                biased;
                int_seq = wait_for_user_interrupt(
                    &self.storage,
                    key,
                    interrupt_rx,
                    turn_interrupt_floor,
                ), if interrupted_seq.is_none() => {
                    interrupted_seq = Some(int_seq);
                    let _ = cancel_tx.send(true);
                }
                _ = wait_lease_lost(lease_lost_rx), if !lost_lease => {
                    lost_lease = true;
                    let _ = cancel_tx.send(true);
                }
                joined = join_set.join_next() => {
                    match joined {
                        Some(Ok((idx, child_tid, obs, was_interrupted))) => {
                            immediate_results.insert(idx, (Some(child_tid), obs, was_interrupted));
                        }
                        Some(Err(err)) => {
                            let _ = err;
                        }
                        None => break,
                    }
                }
            }
        }

        if lost_lease {
            return DelegationBatchStatus::LeaseLost;
        }

        // Commit all parent `agent.tool_result` entries atomically in canonical action order
        let t_res = self.now_ms();
        let mut res_evs = Vec::with_capacity(actions.len());
        for (idx, action) in actions.iter().enumerate() {
            let (child_tid, obs, was_int) = immediate_results.remove(&idx).unwrap_or_else(|| {
                (
                    None,
                    Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason: "sub-agent task ended without result".to_string(),
                    },
                    interrupted_seq.is_some(),
                )
            });
            let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
            let mut payload = serde_json::json!({
                "call_id": action.id,
                "name": action.kind,
                "observation": obs_json,
                "interrupted": was_int || interrupted_seq.is_some(),
            });
            if let Some(tid) = child_tid {
                payload["child_thread_id"] = serde_json::Value::String(tid);
            }
            res_evs.push(NewEventInput {
                event_id: self.next_ev_id("tr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{}", action.id)),
                payload,
                is_user_input: false,
                created_at_ms: t_res,
            });
        }
        let res_len = res_evs.len() as u64;
        if let Some(int_seq) = interrupted_seq {
            *consumed_input_seq = (*consumed_input_seq).max(int_seq);
        }
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                applied_seq,
                cached_events,
                &res_evs,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + res_len),
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id.to_string()),
                    now_ms: t_res,
                },
            )
            .await
            .is_err()
        {
            return DelegationBatchStatus::LeaseLost;
        }

        if let Some(int_seq) = interrupted_seq {
            DelegationBatchStatus::Interrupted(int_seq)
        } else {
            DelegationBatchStatus::Completed
        }
    }

    /// Resolves an `OutcomeRubric` (`Text` or `File` backed by `BlobStorePort` / `kv_entries`).
    async fn resolve_outcome_rubric(
        &self,
        workspace_id: &str,
        rubric: Option<&OutcomeRubric>,
    ) -> Result<Option<String>, String> {
        let Some(r) = rubric else {
            return Ok(None);
        };
        match r {
            OutcomeRubric::Text { content } => Ok(Some(content.clone())),
            OutcomeRubric::File { file_id } => {
                let file = self
                    .storage
                    .get_file(workspace_id, file_id)
                    .await
                    .map_err(|e| format!("failed to look up rubric file `{file_id}`: {e}"))?
                    .ok_or_else(|| format!("rubric file `{file_id}` not found"))?;
                if let Some(blob_store) = &self.blob_store
                    && let Ok(Some(bytes)) = blob_store.get_blob(&file.blob_key).await
                {
                    let text = String::from_utf8(bytes)
                        .map_err(|e| format!("rubric file `{file_id}` is not valid UTF-8: {e}"))?;
                    return Ok(Some(text));
                }
                let kv_key = format!("{workspace_id}:file:{}", file.sha256);
                if let Ok(Some(val)) = self
                    .storage
                    .get_kv("kernel_blobs", &kv_key, self.now_ms())
                    .await
                    && let Some(content) = val.get("content").and_then(|v| v.as_str())
                {
                    return Ok(Some(content.to_string()));
                }
                Err(format!("rubric file `{file_id}` content unavailable"))
            }
        }
    }

    /// Independent Outcome Evaluator Gate (`INV-S16`, `INV-L14`):
    /// Reuses the EXACT same isolated child-thread execution substrate (`run_isolated_child_thread_episode`)
    /// under strict `ShieldLevel::ReadOnly` + zero-side-effect CoW staging verification (`verify_command`),
    /// per-thread `usage_events` attribution (zero double-billing), parent lease authority fencing,
    /// and immediate parent `user.interrupt` orphan cancellation.
    #[allow(clippy::too_many_arguments)]
    async fn evaluate_active_outcome(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        active: &ActiveOutcomeSpec,
        parent_descriptor: &ModelDescriptor,
        agent_spec: &serde_json::Value,
        env_bond: &Arc<dyn EnvironmentSession>,
        compaction_policy: &CompactionPolicy,
        memory_store_id: Option<&str>,
        parent_budget: Budget,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        interrupt_rx: &mut tokio::sync::broadcast::Receiver<DoorbellFrame>,
        turn_interrupt_floor: u64,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> OutcomeEvalFlow {
        if *lease_lost_rx.borrow() {
            return OutcomeEvalFlow::LeaseLost;
        }
        if active.current_iteration >= active.max_iterations {
            return OutcomeEvalFlow::Settled;
        }
        if let Err(reason) = verify_outcome_evaluation_rv(
            active.current_iteration,
            active.max_iterations,
            !*lease_lost_rx.borrow(),
            true,
            false,
            false,
        ) {
            let _ = reason;
            return OutcomeEvalFlow::Settled;
        }

        let safe_oid: String = active
            .outcome_id
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        let grader_thread_id = format!("eval_{safe_oid}_i{}", active.current_iteration);
        let start_span_id = self.next_ev_id("oevs");
        let t_start = self.now_ms();

        // Resolve optional grader model/step overrides from `agent.spec.outcome_grader`
        let grader_spec = agent_spec.get("outcome_grader");
        let grader_desc = ModelDescriptor {
            provider: grader_spec
                .and_then(|g| g.get("provider"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| parent_descriptor.provider.clone()),
            model: grader_spec
                .and_then(|g| g.get("model"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| parent_descriptor.model.clone()),
            provider_config_id: parent_descriptor.provider_config_id.clone(),
        };
        let grader_max_steps = grader_spec
            .and_then(|g| g.get("max_steps"))
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_OUTCOME_GRADER_MAX_STEPS)
            .clamp(1, 16);
        let grader_budget = Budget::new(
            grader_max_steps,
            parent_budget.remaining_cost_picodollars().max(10_000_000),
        );

        let grader_key = ThreadKey::new(&key.workspace_id, &key.session_id, &grader_thread_id);
        let _ = self.storage.ensure_thread(&grader_key, t_start).await;

        // WAL-commit `span.outcome_evaluation_start` + `session.thread_created` atomically under parent fence
        let start_events = vec![
            NewEventInput {
                event_id: start_span_id.clone(),
                event_type: "span.outcome_evaluation_start".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "outcome_id": active.outcome_id,
                    "iteration": active.current_iteration,
                    "max_iterations": active.max_iterations,
                    "description": active.description,
                    "grader_thread_id": grader_thread_id,
                    "epoch": epoch,
                }),
                is_user_input: false,
                created_at_ms: t_start,
            },
            NewEventInput {
                event_id: self.next_ev_id("thrc"),
                event_type: "session.thread_created".to_string(),
                dedupe_key: Some(format!("thread_created:{grader_thread_id}")),
                payload: serde_json::json!({
                    "child_thread_id": grader_thread_id,
                    "parent_thread_id": key.thread_id,
                    "call_id": start_span_id,
                    "agent_id": OUTCOME_GRADER_AGENT_ID,
                    "agent_name": OUTCOME_GRADER_AGENT_NAME,
                    "role": "outcome_grader",
                    "outcome_id": active.outcome_id,
                    "iteration": active.current_iteration,
                    "task": active.description,
                    "shield_level": shield_level_label(ShieldLevel::ReadOnly),
                    "max_steps": grader_budget.max_steps,
                    "max_cost_picodollars": grader_budget.max_cost_picodollars,
                }),
                is_user_input: false,
                created_at_ms: t_start,
            },
        ];
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                applied_seq,
                cached_events,
                &start_events,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some(turn_id.to_string()),
                    now_ms: t_start,
                },
            )
            .await
            .is_err()
        {
            return OutcomeEvalFlow::LeaseLost;
        }

        // Resolve optional rubric file before running grader child thread
        let resolved_rubric = match self
            .resolve_outcome_rubric(&key.workspace_id, active.rubric.as_ref())
            .await
        {
            Ok(r) => r,
            Err(err_msg) => {
                let verdict = OutcomeVerdict {
                    outcome_id: active.outcome_id.clone(),
                    result: OutcomeResultKind::Failed,
                    iteration: active.current_iteration,
                    explanation: err_msg,
                    grader_thread_id: Some(grader_thread_id),
                    evidence: Vec::new(),
                    completeness: OutcomeEvidenceCompleteness::Partial,
                    usage: OutcomeUsageSummary::default(),
                };
                return self
                    .commit_outcome_verdict(
                        key,
                        epoch,
                        turn_id,
                        &start_span_id,
                        active,
                        &verdict,
                        None,
                        applied_seq,
                        consumed_input_seq,
                        cached_events,
                        lease_lost_rx,
                    )
                    .await;
            }
        };

        let grader_prompt =
            build_outcome_grader_prompt(active, resolved_rubric.as_deref(), cached_events);

        // Execute isolated ReadOnly Outcome Grader on the unified child-thread engine,
        // racing against parent `user.interrupt` and parent lease authority loss (`INV-S16`).
        let (cancel_tx, mut child_cancel_rx) = watch::channel(false);
        let storage = self.storage.clone();
        let doorbell = self.doorbell.clone();
        let model_port = self.model_port.clone();
        let prefetch = self.prefetch.clone();
        let env_for_grader = env_bond.clone();
        let parent_key = key.clone();
        let grader_tid_c = grader_thread_id.clone();
        let start_id_c = start_span_id.clone();
        let owner_id = format!("{}_grader_{}", self.config.owner_id, grader_thread_id);
        let lease_ttl_ms = self.config.lease_ttl_ms;
        let command_timeout = self.config.command_timeout;
        let enable_prefetch = self.config.enable_speculative_prefetch;
        let policy = compaction_policy.clone();
        let mem_store_id = memory_store_id.map(str::to_string);

        let mut grader_handle = tokio::spawn(async move {
            run_isolated_child_thread_episode(
                storage,
                doorbell,
                model_port,
                prefetch,
                env_for_grader,
                parent_key,
                grader_tid_c,
                start_id_c,
                OUTCOME_GRADER_AGENT_ID.to_string(),
                OUTCOME_GRADER_AGENT_NAME.to_string(),
                grader_prompt,
                grader_desc,
                ChildThreadRole::OutcomeGrader,
                ShieldLevel::ReadOnly,
                grader_budget,
                owner_id,
                lease_ttl_ms,
                command_timeout,
                enable_prefetch,
                policy,
                mem_store_id,
                &mut child_cancel_rx,
            )
            .await
        });

        let mut interrupted_seq: Option<u64> = None;
        let mut lost_lease = false;
        let report = loop {
            tokio::select! {
                biased;
                int_seq = wait_for_user_interrupt(
                    &self.storage,
                    key,
                    interrupt_rx,
                    turn_interrupt_floor,
                ), if interrupted_seq.is_none() => {
                    interrupted_seq = Some(int_seq);
                    let _ = cancel_tx.send(true);
                }
                _ = wait_lease_lost(lease_lost_rx), if !lost_lease => {
                    lost_lease = true;
                    let _ = cancel_tx.send(true);
                }
                joined = &mut grader_handle => {
                    match joined {
                        Ok(rep) => break rep,
                        Err(err) => break ChildThreadRunReport {
                            observation: Observation::Ambiguous {
                                action_id: start_span_id.clone(),
                                reason: format!("outcome grader task panicked: {err}"),
                            },
                            interrupted: interrupted_seq.is_some(),
                            final_text: String::new(),
                            error_msg: Some(format!("outcome grader task failed: {err}")),
                            usage: OutcomeUsageSummary::default(),
                            evidence: Vec::new(),
                            submitted_verdict: None,
                        },
                    }
                }
            }
        };

        // Fail-closed parent authority check (`INV-S16` / `OutcomeAuthorityLostError`):
        // if parent lease was lost during grading, NEVER commit a stale verdict!
        if lost_lease || *lease_lost_rx.borrow() {
            return OutcomeEvalFlow::LeaseLost;
        }

        let verdict = if report.interrupted || interrupted_seq.is_some() {
            OutcomeVerdict {
                outcome_id: active.outcome_id.clone(),
                result: OutcomeResultKind::Interrupted,
                iteration: active.current_iteration,
                explanation: "Outcome evaluation interrupted by user.".to_string(),
                grader_thread_id: Some(grader_thread_id),
                evidence: report.evidence,
                completeness: OutcomeEvidenceCompleteness::Partial,
                usage: report.usage,
            }
        } else if let Some(err) = report.error_msg
            && report.submitted_verdict.is_none()
        {
            OutcomeVerdict {
                outcome_id: active.outcome_id.clone(),
                result: OutcomeResultKind::Failed,
                iteration: active.current_iteration,
                explanation: format!("Independent grader failed: {err}"),
                grader_thread_id: Some(grader_thread_id),
                evidence: report.evidence,
                completeness: OutcomeEvidenceCompleteness::Partial,
                usage: report.usage,
            }
        } else {
            finalize_grader_verdict(
                &active.outcome_id,
                active.current_iteration,
                active.max_iterations,
                &grader_thread_id,
                report.submitted_verdict.as_ref(),
                &report.final_text,
                report.evidence,
                report.usage,
            )
        };

        self.commit_outcome_verdict(
            key,
            epoch,
            turn_id,
            &start_span_id,
            active,
            &verdict,
            interrupted_seq,
            applied_seq,
            consumed_input_seq,
            cached_events,
            lease_lost_rx,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn commit_outcome_verdict(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        start_span_id: &str,
        active: &ActiveOutcomeSpec,
        verdict: &OutcomeVerdict,
        interrupted_seq: Option<u64>,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        lease_lost_rx: &watch::Receiver<bool>,
    ) -> OutcomeEvalFlow {
        if *lease_lost_rx.borrow() {
            return OutcomeEvalFlow::LeaseLost;
        }
        if let Some(int_seq) = interrupted_seq {
            *consumed_input_seq = (*consumed_input_seq).max(int_seq);
        }

        let t_end = self.now_ms();
        let mut end_payload = serde_json::json!({
            "outcome_id": verdict.outcome_id,
            "outcome_evaluation_start_id": start_span_id,
            "result": verdict.result.as_str(),
            "iteration": verdict.iteration,
            "max_iterations": active.max_iterations,
            "explanation": verdict.explanation,
            "feedback": verdict.explanation,
            "grader_thread_id": verdict.grader_thread_id,
            "evidence": verdict.evidence,
            "completeness": verdict.completeness,
            "epoch": epoch,
        });
        if !verdict.usage.is_zero() {
            end_payload["usage"] = serde_json::json!({
                "input_tokens": verdict.usage.input_tokens,
                "output_tokens": verdict.usage.output_tokens,
                "cache_creation_input_tokens": verdict.usage.cache_creation_input_tokens,
                "cache_read_input_tokens": verdict.usage.cache_read_input_tokens,
                "cost_picodollars": verdict.usage.cost_picodollars,
            });
        }

        let mut events = vec![NewEventInput {
            event_id: self.next_ev_id("oeve"),
            event_type: "span.outcome_evaluation_end".to_string(),
            dedupe_key: None,
            payload: end_payload,
            is_user_input: false,
            created_at_ms: t_end,
        }];

        let needs_revision = verdict.result == OutcomeResultKind::NeedsRevision;
        if needs_revision {
            let next_iter = verdict.iteration.saturating_add(1);
            events.push(NewEventInput {
                event_id: self.next_ev_id("orev"),
                event_type: "user.outcome_revision".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "outcome_id": verdict.outcome_id,
                    "iteration": next_iter,
                    "max_iterations": active.max_iterations,
                    "explanation": verdict.explanation,
                    "text": format!(
                        "[Outcome Revision Required — iteration {}/{}]\nOutcome `{}` was not yet satisfied.\nGrader feedback: {}\nPlease fix the issues and verify your work before finishing.",
                        next_iter,
                        active.max_iterations,
                        verdict.outcome_id,
                        verdict.explanation
                    ),
                }),
                is_user_input: false,
                created_at_ms: t_end,
            });
        }

        let ev_len = events.len() as u64;
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                applied_seq,
                cached_events,
                &events,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + ev_len),
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id.to_string()),
                    now_ms: t_end,
                },
            )
            .await
            .is_err()
        {
            return OutcomeEvalFlow::LeaseLost;
        }

        if let Some(int_seq) = interrupted_seq {
            OutcomeEvalFlow::Interrupted(int_seq)
        } else if needs_revision {
            OutcomeEvalFlow::ContinueRevision
        } else {
            OutcomeEvalFlow::Settled
        }
    }
}

enum DelegationBatchStatus {
    Completed,
    Interrupted(u64),
    LeaseLost,
}

enum OutcomeEvalFlow {
    ContinueRevision,
    Settled,
    Interrupted(u64),
    LeaseLost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChildThreadRole {
    SubAgent,
    OutcomeGrader,
}

struct ChildThreadRunReport {
    observation: Observation,
    interrupted: bool,
    final_text: String,
    error_msg: Option<String>,
    usage: OutcomeUsageSummary,
    evidence: Vec<OutcomeEvidenceEntry>,
    submitted_verdict: Option<serde_json::Value>,
}

async fn wait_cancel_flag(rx: &mut watch::Receiver<bool>) {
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

/// Unified isolated child-thread execution engine (`depth = 1`) shared verbatim by BOTH:
///  - **Sub-Agent Delegation** (`ChildThreadRole::SubAgent`, `INV-S4` / `INV-S15`), AND
///  - **Independent Outcome Grader** (`ChildThreadRole::OutcomeGrader`, `ShieldLevel::ReadOnly`, `INV-S16`).
///
/// Shares the parent's `EnvironmentSession`, enforces strict `child_shield` and `child_budget`,
/// attributes all LLM tokens/picodollars strictly to `child_thread_id` (zero double-billing),
/// forbids depth > 1 re-delegation, and cancels immediately on parent `user.interrupt`.
#[allow(clippy::too_many_arguments)]
async fn run_isolated_child_thread_episode(
    storage: Arc<dyn StoragePort>,
    doorbell: Arc<SessionDoorbell>,
    model_port: Arc<dyn ModelPort>,
    prefetch: Arc<dyn PrefetchStagingPort>,
    env_bond: Arc<dyn EnvironmentSession>,
    parent_key: ThreadKey,
    child_thread_id: String,
    parent_call_id: String,
    agent_id: String,
    agent_name: String,
    task: String,
    descriptor: ModelDescriptor,
    role: ChildThreadRole,
    child_shield: ShieldLevel,
    child_budget: Budget,
    owner_id: String,
    lease_ttl_ms: i64,
    command_timeout: Duration,
    enable_prefetch: bool,
    compaction_policy: CompactionPolicy,
    memory_store_id: Option<String>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> ChildThreadRunReport {
    let child_key = ThreadKey::new(&parent_key.workspace_id, &parent_key.session_id, &child_thread_id);
    let mut seq_counter = 1u64;
    let mut next_id = |prefix: &str| {
        seq_counter += 1;
        format!("{prefix}_{}_{}_{}", child_thread_id, now_ms_raw(), seq_counter)
    };

    let err_report = |action_id: String, msg: String| ChildThreadRunReport {
        observation: Observation::Deterministic {
            action_id,
            payload: serde_json::json!({ "ok": false, "error": msg }),
            cost_picodollars: 0,
        },
        interrupted: false,
        final_text: String::new(),
        error_msg: Some(msg),
        usage: OutcomeUsageSummary::default(),
        evidence: Vec::new(),
        submitted_verdict: None,
    };

    let t0 = now_ms_raw();
    if let Err(err) = storage.ensure_thread(&child_key, t0).await {
        return err_report(parent_call_id, err.to_string());
    }

    let head0 = match storage.read_head(&child_key).await {
        Ok(h) => h,
        Err(err) => return err_report(parent_call_id, err.to_string()),
    };
    let mut child_applied = head0.applied_seq;
    let mut child_events = storage
        .list_thread_events(&child_key, 0)
        .await
        .unwrap_or_default();
    let user_ev = NewEventInput {
        event_id: next_id("cu"),
        event_type: "user.message".to_string(),
        dedupe_key: None,
        payload: serde_json::json!({
            "text": task,
            "parent_thread_id": parent_key.thread_id,
            "parent_call_id": parent_call_id,
            "agent_id": agent_id,
            "agent_name": agent_name,
            "role": match role {
                ChildThreadRole::SubAgent => "subagent",
                ChildThreadRole::OutcomeGrader => "outcome_grader",
            },
        }),
        is_user_input: true,
        created_at_ms: t0,
    };
    let child_input_seq = match storage
        .append_user_events(&child_key, child_applied, &[user_ev], t0)
        .await
    {
        Ok((h, committed)) => {
            child_applied = h.applied_seq;
            child_events.extend(committed.clone());
            doorbell.publish(&committed).await;
            h.last_input_seq
        }
        Err(err) => return err_report(parent_call_id, err.to_string()),
    };

    let child_epoch = match storage
        .acquire_lease(&child_key, 0, &owner_id, t0, lease_ttl_ms)
        .await
    {
        Ok(lease) => lease.epoch,
        Err(err) => return err_report(parent_call_id, err.to_string()),
    };

    let empty_mcp = McpCatalogSnapshot::default();
    let grader_tools = if role == ChildThreadRole::OutcomeGrader {
        outcome_grader_tool_schemas()
    } else {
        Vec::new()
    };
    let mut final_text = String::new();
    let mut stop_reason = "end_turn".to_string();
    let mut interrupted = false;
    let mut usage_summary = OutcomeUsageSummary::default();
    let mut evidence: Vec<OutcomeEvidenceEntry> = Vec::new();
    let mut submitted_verdict: Option<serde_json::Value> = None;
    let mut error_msg: Option<String> = None;

    'child_loop: for step in 0..child_budget.max_steps as usize {
        if *cancel_rx.borrow() {
            interrupted = true;
            stop_reason = "interrupted".to_string();
            break;
        }
        let history = build_turn_history(&child_thread_id, &child_events);
        let episode = reconstruct_episode(
            format!("sub_{child_thread_id}"),
            child_epoch,
            child_shield,
            child_budget,
            &history,
        );
        if episode.terminal || episode.budget.is_exhausted() {
            break;
        }

        // Single-level depth guard (`depth = 1`): empty `delegation_tools`!
        let mut belief = project_belief(
            &child_thread_id,
            0,
            &child_events,
            &compaction_policy,
            &episode,
            &empty_mcp,
            if role == ChildThreadRole::OutcomeGrader {
                None
            } else {
                memory_store_id.as_deref()
            },
            &[],
        );
        if role == ChildThreadRole::OutcomeGrader {
            belief.projected_context["outcome_grader_mode"] = serde_json::Value::Bool(true);
            belief.projected_context["grader_tools"] =
                serde_json::Value::Array(grader_tools.clone());
        }

        let turn_res = tokio::select! {
            biased;
            _ = wait_cancel_flag(cancel_rx) => {
                interrupted = true;
                stop_reason = "interrupted".to_string();
                break;
            }
            res = model_port.select_next(&descriptor, &belief, step) => res,
        };

        let turn_out = match turn_res {
            Ok(out) => out,
            Err(err) => {
                error_msg = Some(err);
                stop_reason = "error".to_string();
                break;
            }
        };

        let step_cost = estimate_turn_cost_picodollars(
            &descriptor.provider,
            &descriptor.model,
            turn_out.input_tokens,
            turn_out.output_tokens,
            turn_out.cache_read_input_tokens,
            turn_out.cache_creation_input_tokens,
        );
        usage_summary.add_step(
            turn_out.input_tokens,
            turn_out.output_tokens,
            turn_out.cache_creation_input_tokens,
            turn_out.cache_read_input_tokens,
            step_cost,
        );
        if turn_out.input_tokens > 0 || turn_out.output_tokens > 0 || step_cost > 0 {
            let _ = storage
                .record_usage_event(UsageEventRecord {
                    workspace_id: child_key.workspace_id.clone(),
                    usage_event_id: next_id("use"),
                    session_id: child_key.session_id.clone(),
                    thread_id: child_key.thread_id.clone(),
                    provider: descriptor.provider.clone(),
                    model: descriptor.model.clone(),
                    input_tokens: turn_out.input_tokens,
                    output_tokens: turn_out.output_tokens,
                    cost_picodollars: step_cost,
                    created_at_ms: now_ms_raw(),
                })
                .await;
        }

        let transition = reduce_stateless_step(
            format!("sub_{child_thread_id}"),
            child_epoch,
            child_shield,
            child_budget,
            &history,
            &Priors::default(),
            turn_out.proposal,
        );

        let batch_actions: Vec<Action> = match transition {
            StatelessTransition::DispatchAction { action, .. } => vec![action],
            StatelessTransition::DispatchBundle { actions, .. } => actions,
            StatelessTransition::Complete { output, .. } => {
                final_text = output
                    .get("text")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| output.to_string());
                let t_msg = now_ms_raw();
                let msg_ev = NewEventInput {
                    event_id: next_id("cmsg"),
                    event_type: "agent.message".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "content": output,
                        "parent_thread_id": parent_key.thread_id,
                        "agent_id": agent_id,
                        "agent_name": agent_name,
                    }),
                    is_user_input: false,
                    created_at_ms: t_msg,
                };
                if let Ok((h, committed)) = storage
                    .commit_runner_events(
                        &child_key,
                        &owner_id,
                        child_epoch,
                        &[msg_ev],
                        &ThreadHeadPatch {
                            expected_applied_seq: child_applied,
                            next_settled_seq: None,
                            next_calls_settled_seq: Some(child_applied + 1),
                            next_consumed_input_seq: Some(child_input_seq),
                            next_phase: "running".to_string(),
                            next_ready_kind: "none".to_string(),
                            next_wake_at_ms: None,
                            next_open_calls_count: 0,
                            next_active_turn_id: Some(format!("sub_{child_thread_id}")),
                            now_ms: t_msg,
                        },
                    )
                    .await
                {
                    child_applied = h.applied_seq;
                    child_events.extend(committed.clone());
                    doorbell.publish(&committed).await;
                }
                break;
            }
            StatelessTransition::Halt { violation, .. } => {
                error_msg = Some(violation.to_string());
                stop_reason = "error".to_string();
                let t_err = now_ms_raw();
                let err_ev = NewEventInput {
                    event_id: next_id("cerr"),
                    event_type: "session.error".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "message": violation.to_string(),
                        "parent_thread_id": parent_key.thread_id,
                    }),
                    is_user_input: false,
                    created_at_ms: t_err,
                };
                if let Ok((h, committed)) = storage
                    .commit_runner_events(
                        &child_key,
                        &owner_id,
                        child_epoch,
                        &[err_ev],
                        &ThreadHeadPatch {
                            expected_applied_seq: child_applied,
                            next_settled_seq: None,
                            next_calls_settled_seq: Some(child_applied + 1),
                            next_consumed_input_seq: Some(child_input_seq),
                            next_phase: "running".to_string(),
                            next_ready_kind: "none".to_string(),
                            next_wake_at_ms: None,
                            next_open_calls_count: 0,
                            next_active_turn_id: None,
                            now_ms: t_err,
                        },
                    )
                    .await
                {
                    child_applied = h.applied_seq;
                    child_events.extend(committed.clone());
                    doorbell.publish(&committed).await;
                }
                break;
            }
            StatelessTransition::Suspend { .. } | StatelessTransition::ActivateOption { .. } => {
                break;
            }
        };

        for action in batch_actions {
            if is_delegation_action_kind(&action.kind) {
                error_msg = Some(
                    "INV-S15: recursive sub-agent delegation forbidden at depth=1".to_string(),
                );
                stop_reason = "error".to_string();
                break 'child_loop;
            }
            // Defense-in-depth (`INV-S16`): Outcome Grader can NEVER run `write_file` or raw `bash`.
            if role == ChildThreadRole::OutcomeGrader
                && !matches!(
                    action.kind.as_str(),
                    "list_dir"
                        | "read_file"
                        | VERIFY_COMMAND_TOOL_NAME
                        | SUBMIT_OUTCOME_VERDICT_TOOL_NAME
                )
            {
                error_msg = Some(format!(
                    "INV-S16: tool `{}` forbidden inside ReadOnly Outcome Grader thread",
                    action.kind
                ));
                stop_reason = "error".to_string();
                break 'child_loop;
            }

            let t_u = now_ms_raw();
            let use_ev = NewEventInput {
                event_id: next_id("ctu"),
                event_type: "agent.tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "effect_class": action.effect_class,
                    "input": action.params,
                    "parent_thread_id": parent_key.thread_id,
                }),
                is_user_input: false,
                created_at_ms: t_u,
            };
            if let Ok((h, committed)) = storage
                .commit_runner_events(
                    &child_key,
                    &owner_id,
                    child_epoch,
                    &[use_ev],
                    &ThreadHeadPatch {
                        expected_applied_seq: child_applied,
                        next_settled_seq: None,
                        next_calls_settled_seq: None,
                        next_consumed_input_seq: Some(child_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 1,
                        next_active_turn_id: Some(format!("sub_{child_thread_id}")),
                        now_ms: t_u,
                    },
                )
                .await
            {
                child_applied = h.applied_seq;
                child_events.extend(committed.clone());
                doorbell.publish(&committed).await;
            }

            let mut verdict_submitted_now = false;
            let obs = if role == ChildThreadRole::OutcomeGrader
                && action.kind == SUBMIT_OUTCOME_VERDICT_TOOL_NAME
            {
                submitted_verdict = Some(action.params.clone());
                verdict_submitted_now = true;
                Observation::Deterministic {
                    action_id: action.id.clone(),
                    payload: serde_json::json!({ "ok": true, "recorded": true }),
                    cost_picodollars: 0,
                }
            } else if role == ChildThreadRole::OutcomeGrader
                && action.kind == VERIFY_COMMAND_TOOL_NAME
            {
                let obs = tokio::select! {
                    biased;
                    _ = wait_cancel_flag(cancel_rx) => {
                        interrupted = true;
                        stop_reason = "interrupted".to_string();
                        break 'child_loop;
                    }
                    obs = env_bond.step_readonly_staging_async(&action, command_timeout) => obs,
                };
                if evidence.len() < 32 {
                    let target = action
                        .params
                        .get("command")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let (exit_code, summary) = match &obs {
                        Observation::Deterministic { payload, .. } => {
                            let code = payload.get("exit_code").and_then(|v| v.as_i64()).map(|c| c as i32);
                            let out = payload
                                .get("stdout")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            let err = payload
                                .get("stderr")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            let s = if !out.is_empty() {
                                out.chars().take(180).collect()
                            } else if !err.is_empty() {
                                format!("stderr: {}", err.chars().take(160).collect::<String>())
                            } else {
                                format!("exit_code={}", code.unwrap_or(-1))
                            };
                            (code, s)
                        }
                        Observation::Ambiguous { reason, .. } => (None, reason.clone()),
                        Observation::Noisy { summary, .. } => (None, summary.clone()),
                        _ => (None, "observed".to_string()),
                    };
                    evidence.push(OutcomeEvidenceEntry {
                        kind: OutcomeEvidenceKind::Command,
                        target,
                        exit_code,
                        summary,
                    });
                }
                obs
            } else {
                let obs = tokio::select! {
                    biased;
                    _ = wait_cancel_flag(cancel_rx) => {
                        interrupted = true;
                        stop_reason = "interrupted".to_string();
                        break 'child_loop;
                    }
                    obs = execute_env_action_with_prefetch_shared(
                        &child_key,
                        &env_bond,
                        &prefetch,
                        &action,
                        command_timeout,
                        enable_prefetch,
                    ) => obs,
                };
                if role == ChildThreadRole::OutcomeGrader
                    && matches!(action.kind.as_str(), "read_file" | "list_dir")
                    && evidence.len() < 32
                {
                    let target = action
                        .params
                        .get("path")
                        .and_then(|v| v.as_str())
                        .unwrap_or(".")
                        .to_string();
                    let summary = match &obs {
                        Observation::Deterministic { payload, .. } => {
                            if let Some(err) = payload.get("error").and_then(|v| v.as_str()) {
                                format!("error: {err}")
                            } else if let Some(c) = payload.get("content").and_then(|v| v.as_str()) {
                                format!("read {} bytes", c.len())
                            } else {
                                "inspected".to_string()
                            }
                        }
                        _ => "inspected".to_string(),
                    };
                    evidence.push(OutcomeEvidenceEntry {
                        kind: OutcomeEvidenceKind::File,
                        target,
                        exit_code: None,
                        summary,
                    });
                }
                obs
            };

            let t_r = now_ms_raw();
            let res_ev = NewEventInput {
                event_id: next_id("ctr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{}", action.id)),
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "observation": serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null),
                }),
                is_user_input: false,
                created_at_ms: t_r,
            };
            if let Ok((h, committed)) = storage
                .commit_runner_events(
                    &child_key,
                    &owner_id,
                    child_epoch,
                    &[res_ev],
                    &ThreadHeadPatch {
                        expected_applied_seq: child_applied,
                        next_settled_seq: None,
                        next_calls_settled_seq: Some(child_applied + 1),
                        next_consumed_input_seq: Some(child_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 0,
                        next_active_turn_id: Some(format!("sub_{child_thread_id}")),
                        now_ms: t_r,
                    },
                )
                .await
            {
                child_applied = h.applied_seq;
                child_events.extend(committed.clone());
                doorbell.publish(&committed).await;
            }
            if verdict_submitted_now || matches!(obs, Observation::Ambiguous { .. }) {
                break 'child_loop;
            }
        }
    }

    // Emit AMA `session.thread_status_idle` (with explicit `interrupted` boolean for #777!)
    // and release child thread lease cleanly.
    let t_idle = now_ms_raw();
    let idle_ev = NewEventInput {
        event_id: next_id("cidle"),
        event_type: "session.thread_status_idle".to_string(),
        dedupe_key: None,
        payload: serde_json::json!({
            "thread_id": child_thread_id,
            "parent_thread_id": parent_key.thread_id,
            "parent_call_id": parent_call_id,
            "agent_id": agent_id,
            "agent_name": agent_name,
            "role": match role {
                ChildThreadRole::SubAgent => "subagent",
                ChildThreadRole::OutcomeGrader => "outcome_grader",
            },
            "stop_reason": stop_reason,
            "interrupted": interrupted,
            "output_text": final_text,
            "error": error_msg,
        }),
        is_user_input: false,
        created_at_ms: t_idle,
    };
    if let Ok((h, committed)) = storage
        .commit_runner_events(
            &child_key,
            &owner_id,
            child_epoch,
            &[idle_ev],
            &ThreadHeadPatch {
                expected_applied_seq: child_applied,
                next_settled_seq: None,
                next_calls_settled_seq: Some(child_applied + 1),
                next_consumed_input_seq: Some(child_input_seq),
                next_phase: "running".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 0,
                next_active_turn_id: None,
                now_ms: t_idle,
            },
        )
        .await
    {
        child_applied = h.applied_seq;
        doorbell.publish(&committed).await;
    }
    let _ = storage
        .settle_thread(
            &child_key,
            &owner_id,
            child_epoch,
            child_applied,
            child_input_seq,
            t_idle + 1,
        )
        .await;

    let observation = if interrupted {
        Observation::Ambiguous {
            action_id: parent_call_id,
            reason: format!("child thread `{child_thread_id}` cancelled by parent user.interrupt"),
        }
    } else if let Some(ref err) = error_msg {
        Observation::Deterministic {
            action_id: parent_call_id,
            payload: serde_json::json!({
                "ok": false,
                "child_thread_id": child_thread_id,
                "agent_id": agent_id,
                "error": err,
            }),
            cost_picodollars: usage_summary.cost_picodollars,
        }
    } else {
        Observation::Deterministic {
            action_id: parent_call_id,
            payload: serde_json::json!({
                "ok": true,
                "child_thread_id": child_thread_id,
                "agent_id": agent_id,
                "agent_name": agent_name,
                "text": final_text,
            }),
            cost_picodollars: usage_summary.cost_picodollars,
        }
    };

    ChildThreadRunReport {
        observation,
        interrupted,
        final_text,
        error_msg,
        usage: usage_summary,
        evidence,
        submitted_verdict,
    }
}

async fn execute_env_action_with_prefetch_shared(
    key: &ThreadKey,
    env_bond: &Arc<dyn EnvironmentSession>,
    prefetch: &Arc<dyn PrefetchStagingPort>,
    action: &Action,
    timeout: Duration,
    enable_prefetch: bool,
) -> Observation {
    let scope = infer_action_scope(action);
    let is_pure_epistemic = action.effect_class == ActionEffectClass::Epistemic
        && !scope.is_mutating()
        && matches!(action.kind.as_str(), "read_file" | "list_dir" | "bash");

    if enable_prefetch && is_pure_epistemic {
        let epoch = prefetch
            .current_write_epoch(&key.workspace_id, &key.session_id)
            .await;
        let pf_key = SpeculativePrefetchKey::new(
            &key.workspace_id,
            &key.session_id,
            epoch,
            "env",
            &action.kind,
            &action.params,
        );
        if let Some(cached) = prefetch
            .wait_for_ready(&pf_key, now_ms_raw(), Duration::from_millis(250))
            .await
            && let Ok(mut obs) = serde_json::from_value::<Observation>(cached)
        {
            // Rebind `action_id` cleanly in case a retried turn hit the exact same epoch-valid read.
            match &mut obs {
                Observation::Deterministic { action_id, .. }
                | Observation::Noisy { action_id, .. }
                | Observation::Ambiguous { action_id, .. } => {
                    *action_id = action.id.clone();
                }
                _ => {}
            }
            return obs;
        }
    }

    let obs = env_bond.step_async(action, timeout).await;
    if !is_pure_epistemic {
        prefetch
            .bump_write_epoch(&key.workspace_id, &key.session_id)
            .await;
    }
    obs
}

fn is_external_result_event(event_type: &str) -> bool {
    matches!(
        event_type,
        "user.mcp_tool_result"
            | "user.custom_tool_result"
            | "user.tool_confirmation"
            | "user.server_tool_result"
            | "user.code_step_result"
    )
}

fn external_result_to_observation(call_id: &str, payload: &serde_json::Value) -> Observation {
    if payload.get("status").and_then(|v| v.as_str()) == Some("ambiguous") {
        Observation::Ambiguous {
            action_id: call_id.to_string(),
            reason: payload
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("external call ambiguous")
                .to_string(),
        }
    } else {
        Observation::Deterministic {
            action_id: call_id.to_string(),
            payload: payload.clone(),
            cost_picodollars: 0,
        }
    }
}

/// Purely reconstructs the current turn's `pomdp::History` from committed EventLog entries
/// since the latest `user.message` or `user.outcome_revision`. Zero hidden state!
fn build_turn_history(thread_id: &str, events: &[SessionEventRecord]) -> History {
    let mut history = History::new(thread_id);
    let start_idx = events
        .iter()
        .rposition(|e| {
            e.event_type == "user.message"
                || e.event_type == "user.outcome_revision"
                || e.event_type == "user.define_outcome"
        })
        .unwrap_or(0);
    let turn_slice = &events[start_idx..];

    let mut effect_classes: BTreeMap<String, ActionEffectClass> = BTreeMap::new();
    for ev in turn_slice {
        if ev.event_type == "agent.tool_use" || ev.event_type == "agent.mcp_tool_use" {
            if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                let cls = ev
                    .payload
                    .get("effect_class")
                    .and_then(|v| serde_json::from_value::<ActionEffectClass>(v.clone()).ok())
                    .unwrap_or(ActionEffectClass::Pragmatic);
                effect_classes.insert(cid.to_string(), cls);
            }
        }
    }

    for ev in turn_slice {
        if ev.event_type == "agent.tool_result" || ev.event_type == "agent.mcp_tool_result" {
            let cid = ev
                .payload
                .get("call_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let kind = ev
                .payload
                .get("name")
                .or_else(|| ev.payload.get("tool_name"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let effect_class = effect_classes
                .get(&cid)
                .copied()
                .unwrap_or(ActionEffectClass::Epistemic);
            let obs = ev
                .payload
                .get("observation")
                .and_then(|v| serde_json::from_value::<Observation>(v.clone()).ok())
                .unwrap_or_else(|| Observation::Deterministic {
                    action_id: cid.clone(),
                    payload: ev.payload.clone(),
                    cost_picodollars: 0,
                });
            history.push(
                Some(Action {
                    id: cid,
                    kind,
                    effect_class,
                    estimated_cost_picodollars: 0,
                    params: serde_json::Value::Null,
                }),
                obs,
            );
        }
    }
    history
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

/// Resolves immediately (<1ms via Doorbell, with storage resync only on lag) when a
/// `user.interrupt` event with `thread_seq > min_interrupt_seq` commits on `key`.
/// Callers check `find_pending_interrupt_seq` before entering `tokio::select!` so no
/// SQL query future is ever cancelled mid-flight inside `select!`.
async fn wait_for_user_interrupt(
    storage: &Arc<dyn StoragePort>,
    key: &ThreadKey,
    rx: &mut tokio::sync::broadcast::Receiver<DoorbellFrame>,
    min_interrupt_seq: u64,
) -> u64 {
    loop {
        match rx.recv().await {
            Ok(DoorbellFrame::Canonical(ev))
                if ev.thread_id == key.thread_id
                    && ev.event_type == "user.interrupt"
                    && ev.thread_seq > min_interrupt_seq =>
            {
                return ev.thread_seq;
            }
            Ok(_) => continue,
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                if let Ok(evs) = storage.list_thread_events(key, min_interrupt_seq).await
                    && let Some(ev) = evs.iter().rev().find(|e| {
                        e.event_type == "user.interrupt" && e.thread_seq > min_interrupt_seq
                    })
                {
                    return ev.thread_seq;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                std::future::pending::<()>().await;
            }
        }
    }
}

fn project_belief(
    thread_id: &str,
    base_seq: u64,
    events: &[SessionEventRecord],
    policy: &CompactionPolicy,
    episode: &Episode,
    mcp_ctx: &McpCatalogSnapshot,
    memory_store_id: Option<&str>,
    delegation_tools: &[serde_json::Value],
) -> Belief {
    let (compaction_summary, active_events) = slice_events_for_active_window(events, base_seq);
    let micro_compacted = micro_compact_events(
        &active_events,
        policy.keep_recent_events,
        policy.micro_compact_max_payload_chars,
    );

    let last_user_prompt = micro_compacted
        .iter()
        .rev()
        .find(|e| {
            e.event_type == "user.message"
                || e.event_type == "user.outcome_revision"
                || e.event_type == "user.define_outcome"
        })
        .and_then(|e| {
            e.payload
                .get("text")
                .or_else(|| e.payload.get("description"))
                .and_then(|v| v.as_str())
        })
        .unwrap_or("")
        .to_string();
    let last_observation = micro_compacted
        .iter()
        .rev()
        .find(|e| e.event_type == "agent.tool_result" || e.event_type == "agent.mcp_tool_result")
        .map(|e| e.payload.clone())
        .unwrap_or(serde_json::Value::Null);
    let compact_events: Vec<serde_json::Value> = micro_compacted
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
        "base_seq": base_seq,
        "last_user_prompt": last_user_prompt,
        "last_observation": last_observation,
        "events": compact_events
    });
    if let Some(summary) = compaction_summary {
        projected["compaction_summary"] = serde_json::Value::String(summary);
    }
    if let Some(ms_id) = memory_store_id {
        projected["memory_store_id"] = serde_json::Value::String(ms_id.to_string());
    }
    if !mcp_ctx.is_empty() {
        projected["mcp_catalog"] = mcp_ctx.to_context_json();
    }
    if !delegation_tools.is_empty() {
        projected["delegation_tools"] = serde_json::Value::Array(delegation_tools.to_vec());
    }
    if (thread_id == "main" || thread_id == "sthr_primary")
        && let Some(active_outcome) = extract_active_outcome_from_events(events)
    {
        projected["active_outcome"] = serde_json::json!({
            "outcome_id": active_outcome.outcome_id,
            "description": active_outcome.description,
            "iteration": active_outcome.current_iteration,
            "max_iterations": active_outcome.max_iterations,
        });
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
