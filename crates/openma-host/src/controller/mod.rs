//! v2 Closed-Loop `EpisodeController` — Ring 3 runtime shell driving the 100% stateless `openma_core::pomdp`
//! reducer (`reconstruct_episode` + `reduce_stateless_step`) with:
//! - Concurrent semaphore-bounded episode dispatch + background `renew_lease` heartbeat
//! - Short in-memory Hot Wait (`hot_wait_window`) for fast tools (<ms latency via Doorbell)
//! - Graceful Cold Hibernation (`park_thread_for_calls` -> `RequiresAction`, releasing lease & RAM)
//!   for slow external tools (`mcp_call` / `custom_tool` / `server_tool` / durable `code_mode`)
//! - Stateless cross-node / cross-epoch resume reconstructing `Episode` & `History` purely from EventLog
//!
//! Modularized cleanly across focused sub-modules:
//! - `episode`: main leased episode execution loop (`execute_claimed_episode`)
//! - `step_driver`: direct ILVM `episode_step_v1_tokio::drive_tokio_interruptible` host driver (`OnViolation::FailFast`)
//! - `dispatch`: single-action & `ScoreboardDag` bundle dispatch arms
//! - `egress_env`: Single-Flight `environment_build` provisioning & `HostEgressProxy` RAII binding
//! - `settle`: pre-inference compaction cutover (`INV-S11`) & post-loop CAS #5 settlement
//! - `compaction`: dual-mode compaction (`SyncOnly` / `HybridAsync`) + ILVM `cold_offload_pipeline_v1` auto-offload
//! - `tools`: MCP catalog warmup, external result hot-wait/reconcile, memory/env execution, `ScoreboardDag`
//! - `delegation`: Multi-Thread Sub-Agent delegation + unified isolated child-thread runtime (`depth=1`)
//! - `outcome`: Independent Goal-Conditioned Outcome Evaluator (`INV-S16`, `INV-L14`)
//! - `helpers`: steering CAS commit, interrupt/lease watches, belief projection & terminal error helpers

mod acp_harness;
mod compaction;
mod delegation;
mod dispatch;
mod egress_env;
mod episode;
mod helpers;
mod outcome;
mod settle;
mod step_driver;
mod tools;

pub use compaction::{CompactionSummarizer, DeterministicCompactionSummarizer};

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use openma_core::pomdp::CompactionPolicy;
use openma_storage::prefetch::{InMemoryPrefetchStore, PrefetchStagingPort};
use openma_storage::{
    BlobStorePort, EventLogTieringService, ImmutableManifestCache, OffloadOutcome, StorageError,
    StoragePort,
};
use tokio::sync::{Notify, Semaphore};

use crate::admission::CompositeAdmissionHook;
use crate::doorbell::SessionDoorbell;
use crate::model_port::ModelPort;
use crate::ports::{
    AcpHarnessPort, AdmissionHookPort, CodeModeBondPort, EnvironmentBondFactory, McpBondPort,
    ServerToolBondPort,
};
use crate::vault::VaultService;
use helpers::now_ms_raw;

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


pub struct EpisodeController {
    storage: Arc<dyn StoragePort>,
    blob_store: Option<Arc<dyn BlobStorePort>>,
    manifest_cache: Arc<ImmutableManifestCache>,
    doorbell: Arc<SessionDoorbell>,
    wake_notify: Arc<Notify>,
    model_port: Arc<dyn ModelPort>,
    env_factory: Arc<dyn EnvironmentBondFactory>,
    admission: Arc<dyn AdmissionHookPort>,
    vault: Option<Arc<VaultService>>,
    mcp_port: Option<Arc<dyn McpBondPort>>,
    server_tool_port: Option<Arc<dyn ServerToolBondPort>>,
    code_mode_port: Option<Arc<dyn CodeModeBondPort>>,
    acp_harness_port: Option<Arc<dyn AcpHarnessPort>>,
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
        let admission: Arc<dyn AdmissionHookPort> =
            Arc::new(CompositeAdmissionHook::from_env(storage.clone()));
        Self {
            storage,
            blob_store: None,
            manifest_cache: Arc::new(ImmutableManifestCache::new(256)),
            doorbell,
            wake_notify,
            model_port,
            env_factory,
            admission,
            vault: None,
            mcp_port: None,
            server_tool_port: None,
            code_mode_port: None,
            acp_harness_port: None,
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

    /// Overrides the pluggable Governance / Billing Admission Hook evaluated before each LLM turn.
    pub fn with_admission_hook(mut self, admission: Arc<dyn AdmissionHookPort>) -> Self {
        self.admission = admission;
        self
    }

    /// Attaches `VaultService` so per-session Host Egress Proxies can resolve host-bound
    /// Vault credentials strictly on the host side (`INV-SEC4`).
    pub fn with_vault(mut self, vault: Arc<VaultService>) -> Self {
        self.vault = Some(vault);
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
        let Some(blobs) = &self.blob_store else {
            return Ok(Vec::new());
        };
        let now = self.now_ms();
        crate::cold_offload_driver::sweep_dormant_threads_via_ilvm(
            Arc::clone(&self.storage),
            Arc::clone(blobs),
            Arc::clone(&self.manifest_cache),
            now.saturating_sub(idle_after_ms.max(0)),
            now,
            limit,
        )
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

    /// Attaches a shielded Ring 3 `ServerToolBondPort` (`web_fetch`, `web_search`) so
    /// `EpisodeController` dispatches server tools directly inside the turn & ScoreboardDag.
    pub fn with_server_tool_port(mut self, port: Arc<dyn ServerToolBondPort>) -> Self {
        self.server_tool_port = Some(port);
        self
    }

    /// Attaches a durable Ring 3 `CodeModeBondPort` (`code_mode` / `code_mode_exec`) so
    /// `EpisodeController` executes EventLog-replayed durable code-mode steps inline.
    pub fn with_code_mode_port(mut self, port: Arc<dyn CodeModeBondPort>) -> Self {
        self.code_mode_port = Some(port);
        self
    }

    /// Attaches a decoupled Ring 3 `AcpHarnessPort` (`bonds/acp-harness`) so `EpisodeController`
    /// can run external ACP Sandbox Harnesses (`claude-acp`, `codex-acp`, `pi-acp`, custom commands)
    /// as Shielded POMDP `OpaquePolicy` instances (`INV-S33`, `INV-L33`).
    pub fn with_acp_harness_port(mut self, port: Arc<dyn AcpHarnessPort>) -> Self {
        self.acp_harness_port = Some(port);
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
}
