//! Narrow Ring 3 Runtime Ports decoupling `api.rs` and `controller.rs` from concrete Outer Bonds.
//!
//! `api.rs` and `controller.rs` depend ONLY on these traits — never on concrete `openma-bond-*` crates.
//! Concrete Bond adapters are wired exclusively in `bond_adapters.rs` and the composition root `main.rs`.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use openma_core::acp_harness::AcpHarnessSpec;
use openma_core::pomdp::{Action, Observation, ShieldLevel};
use openma_core::protocol::SessionEventRecord;
use openma_storage::ThreadKey;
use tokio::sync::{Notify, mpsc, watch};

/// Active leased sandbox session abstraction used by `EpisodeController`.
/// `Send + Sync` with `&self` `step_async` so Scoreboard DAG ready actions execute concurrently!
#[async_trait]
pub trait EnvironmentSession: Send + Sync {
    fn root_display(&self) -> String;
    fn lease_epoch(&self) -> u64;
    fn lease_state_label(&self) -> String;
    async fn step_async(&self, action: &Action, default_timeout: Duration) -> Observation;
    fn release_and_tombstone(&self) -> Result<(), String>;

    /// Runtime-only host egress proxy environment variables (`HTTP_PROXY`/`HTTPS_PROXY`/
    /// `OPENMA_EGRESS_GATEWAY_URL`) attached to this leased sandbox session (`INV-SEC4`).
    fn runtime_egress_env(&self) -> BTreeMap<String, String> {
        BTreeMap::new()
    }

    /// Optional Outer-Ring (Ring 4) opt-in `hS` speculative CoW execution for an ordered
    /// sequence of opaque `bash` commands. Returns `None` when disabled or unsupported,
    /// transparently falling back to Tier 0 Scoreboard DAG execution.
    async fn try_execute_speculative_bash_batch(
        &self,
        _actions: &[Action],
        _default_timeout: Duration,
    ) -> Option<Vec<Observation>> {
        None
    }

    /// Zero-side-effect CoW staging command verification for Independent Outcome Graders (`INV-S16`):
    /// runs `action` inside an ephemeral copy of the workspace that is discarded on completion or cancel.
    async fn step_readonly_staging_async(
        &self,
        action: &Action,
        _default_timeout: Duration,
    ) -> Observation {
        Observation::Deterministic {
            action_id: action.id.clone(),
            payload: serde_json::json!({
                "error": "read-only CoW staging verification unsupported on this environment bond"
            }),
            cost_picodollars: 0,
        }
    }
}

/// Result of provisioning an Environment Bond session, including optional BuildKit/Snapshot
/// Single-Flight cache metrics and immutable scrubbed artifact reference.
pub struct ProvisionedEnvironmentSession {
    pub session: Arc<dyn EnvironmentSession>,
    pub backend: openma_core::env_layers::EnvPrepBackend,
    pub artifact_ref: Option<String>,
    pub layers_built: usize,
    pub layers_hit: usize,
    pub single_flight_joins: usize,
}

/// Summary of eager BuildKit / Snapshot layer materialization without booting a sandbox yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterializedLayerSummary {
    pub backend: openma_core::env_layers::EnvPrepBackend,
    pub artifact_ref: String,
    pub layers_built: usize,
    pub layers_hit: usize,
    pub single_flight_joins: usize,
}

/// Optional zero-secret Egress networking, compiled IP/host firewall, & proxy environment attached
/// to a provisioned sandbox (`INV-SEC4`, `INV-SEC7`).
#[derive(Debug, Clone, Default)]
pub struct SandboxEgressAttachment {
    pub network_policy: Option<openma_core::egress::EnvironmentNetworkPolicy>,
    pub compiled_firewall: Option<openma_core::egress::CompiledSandboxFirewall>,
    pub egress_env: BTreeMap<String, String>,
}

/// Factory port for provisioning & claiming an Environment Bond session.
#[async_trait]
pub trait EnvironmentBondFactory: Send + Sync {
    fn provision_and_claim(
        &self,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Arc<dyn EnvironmentSession>, String>;

    /// Reports whether this factory's sandbox provider exposes native image baking & storage
    /// (e.g. E2B Template.build, Daytona Image/Snapshot Builder, Modal Image — zero OCI registry needed).
    fn sandbox_native_available(&self) -> bool {
        false
    }

    /// Reports whether this factory currently has a live BuildKit backend + image store available
    /// (`BuildKitFirst` falls back transparently to `SandboxNative` / `Snapshot` when `false`).
    fn buildkit_available(&self) -> bool {
        false
    }

    /// Reports honest sandbox-layer network egress enforcement capabilities (`INV-SEC7`):
    /// whether the underlying sandbox enforces a non-bypassable firewall, host allowlist,
    /// IP/CIDR whitelist, or airgapped mode. Defaults strictly to `Unsupported` (fail-closed!).
    fn egress_capabilities(&self) -> openma_core::egress::SandboxEgressCapabilities {
        openma_core::egress::SandboxEgressCapabilities::default()
    }

    /// Provisions & claims a sandbox session using an optional strategy-driven BuildKit/Snapshot
    /// layer stack plan (`BuildKitFirst -> Snapshot fallback -> DirectLiveSetup`).
    async fn provision_and_claim_with_plan(
        &self,
        session_id: &str,
        thread_id: &str,
        _plan: Option<&openma_core::env_layers::EnvLayerStackPlan>,
    ) -> Result<ProvisionedEnvironmentSession, String> {
        let session = self.provision_and_claim(session_id, thread_id)?;
        Ok(ProvisionedEnvironmentSession {
            session,
            backend: openma_core::env_layers::EnvPrepBackend::DirectLive,
            artifact_ref: None,
            layers_built: 0,
            layers_hit: 0,
            single_flight_joins: 0,
        })
    }

    /// Provisions & claims a sandbox session with optional layer plan AND zero-secret Host Egress
    /// Proxy attachment (`HTTP_PROXY`/`HTTPS_PROXY`/`OPENMA_EGRESS_GATEWAY_URL`, `INV-SEC4`).
    async fn provision_and_claim_with_egress(
        &self,
        session_id: &str,
        thread_id: &str,
        plan: Option<&openma_core::env_layers::EnvLayerStackPlan>,
        _egress: Option<SandboxEgressAttachment>,
    ) -> Result<ProvisionedEnvironmentSession, String> {
        self.provision_and_claim_with_plan(session_id, thread_id, plan)
            .await
    }

    /// Eagerly materializes an `EnvLayerStackPlan` into the factory's Single-Flight layer cache
    /// (backing `POST /v1/environment_builds/:build_id/materialize`).
    async fn materialize_layer_plan(
        &self,
        _plan: &openma_core::env_layers::EnvLayerStackPlan,
    ) -> Result<MaterializedLayerSummary, String> {
        Err("environment bond factory does not support eager layer materialization".to_string())
    }

    /// Evicts a `gone` layer key from the factory's live Single-Flight cache.
    fn invalidate_layer(&self, _layer_key: &str) -> bool {
        false
    }
}

/// Zero-dependency fallback Environment Bond session used by minimal 0-Bond builds:
/// allows pure LLM conversation, memory tools, and external MCP/custom tools to run cleanly,
/// returning a clear deterministic error observation only if a local sandbox tool is invoked.
#[derive(Debug, Default)]
struct NoopEnvironmentSession;

#[async_trait]
impl EnvironmentSession for NoopEnvironmentSession {
    fn root_display(&self) -> String {
        "(no-env-bond)".to_string()
    }

    fn lease_epoch(&self) -> u64 {
        0
    }

    fn lease_state_label(&self) -> String {
        "noop".to_string()
    }

    async fn step_async(&self, action: &Action, _default_timeout: Duration) -> Observation {
        Observation::Deterministic {
            action_id: action.id.clone(),
            payload: serde_json::json!({
                "error": "no environment bond attached (compile with feature `bond-env-local` or pass `--env-bond-url`)"
            }),
            cost_picodollars: 0,
        }
    }

    fn release_and_tombstone(&self) -> Result<(), String> {
        Ok(())
    }
}

/// Zero-dependency fallback Environment Bond factory used by minimal 0-Bond builds
/// (when compiled without `bond-env-local` and no `--env-bond-url` sidecar is attached).
#[derive(Debug, Default)]
pub struct NoopEnvironmentBondFactory;

impl EnvironmentBondFactory for NoopEnvironmentBondFactory {
    fn provision_and_claim(
        &self,
        _session_id: &str,
        _thread_id: &str,
    ) -> Result<Arc<dyn EnvironmentSession>, String> {
        Ok(Arc::new(NoopEnvironmentSession))
    }
}

/// Compact, Prompt-Cache-frozen MCP catalog view exposed to `EpisodeController` without leaking
/// private MCP Bond storage tables or concrete MCP SDK types into Ring 3.
#[derive(Debug, Clone, Default)]
pub struct McpCatalogSnapshot {
    pub index: Vec<serde_json::Value>,
    pub frozen_hashes: BTreeMap<String, String>,
    pub server_routes: BTreeMap<String, String>,
    pub availability_notices: Vec<String>,
    pub activated_tools: Vec<String>,
    /// Monotonically appended full `{ server_name, tool }` definitions unlocked via `tool_search`
    /// within the current Compaction window (appended to LLM `tools[]` tail to preserve Prompt Cache).
    pub unlocked_tools: Vec<serde_json::Value>,
    /// Opaque serialized tool definitions owned by the MCP Bond adapter for `tool_search`.
    pub opaque_catalog_json: serde_json::Value,
    /// `true` when any server's live `schema_sha256` drifted from its `frozen_schema_sha256`
    /// within the current Compaction window (uPOMDP VoI signal for window renewal).
    pub has_schema_drift: bool,
}

impl McpCatalogSnapshot {
    pub fn is_empty(&self) -> bool {
        self.index.is_empty()
            && self.frozen_hashes.is_empty()
            && self.availability_notices.is_empty()
    }

    pub fn to_context_json(&self) -> serde_json::Value {
        serde_json::json!({
            "index": self.index,
            "frozen_hashes": self.frozen_hashes,
            "server_routes": self.server_routes,
            "availability_notices": self.availability_notices,
            "activated_tools": self.activated_tools,
            "unlocked_tools": self.unlocked_tools,
        })
    }
}

/// Narrow EventLog-decoupled MCP Bond port used by `api.rs` and `controller.rs`.
#[async_trait]
pub trait McpBondPort: Send + Sync {
    async fn register_session_servers_pending(
        &self,
        key: &ThreadKey,
        servers: &[serde_json::Value],
        now_ms: i64,
    ) -> bool;

    async fn load_thread_catalog(
        &self,
        key: &ThreadKey,
        now_ms: i64,
        grace_window: Duration,
        mcp_wake: &Notify,
        mcp_ready_notify: &Notify,
    ) -> McpCatalogSnapshot;

    async fn bump_call_demand(
        &self,
        workspace_id: &str,
        session_id: &str,
        route: &str,
        now_ms: i64,
    );

    fn search_tools(
        &self,
        catalog: &mut McpCatalogSnapshot,
        query: &str,
        limit: usize,
    ) -> Vec<serde_json::Value>;

    /// Deterministically reconstructs `activated_tools` and `unlocked_tools` from durable
    /// `agent.tool_result(tool_search)` EventLog records so Cold Hibernation and restarts
    /// preserve the exact Prompt Cache tool declaration order with zero extra DB writes.
    fn restore_activated_from_events(
        &self,
        _catalog: &mut McpCatalogSnapshot,
        _events: &[SessionEventRecord],
    ) {
    }

    /// Advances the MCP Prompt Cache compaction window for all routes bound to `key`
    /// (`window_generation += 1`, unfreezes `frozen_schema_sha256`, schedules fresh `tools/list`).
    /// Returns `true` if any server states were bumped.
    async fn advance_compaction_window(&self, _key: &ThreadKey, _now_ms: i64) -> bool {
        false
    }

    /// Invalidates cached MCP discovery schemas (`schema_sha256` & `frozen_schema_sha256`) and
    /// supersedes in-flight warmups when a bound Vault credential rotates or is revoked (`INV-SEC3`).
    async fn invalidate_credentials(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _route: &str,
        _server_name: &str,
        _now_ms: i64,
    ) -> bool {
        false
    }
}

/// Narrow Ring 3 port for invoking a Durable `code_mode` script turn without coupling
/// `api.rs` or `controller.rs` to concrete `openma-bond-code-mode` internals.
#[async_trait]
pub trait CodeModeBondPort: Send + Sync {
    #[allow(clippy::too_many_arguments)]
    async fn run_script_step(
        &self,
        key: &ThreadKey,
        run_id: &str,
        script_source: &str,
        owner_id: &str,
        expected_epoch: u64,
        now_ms: i64,
    ) -> Result<serde_json::Value, String>;
}

/// Structured error category returned by `MatterBondPort` so Ring 3 HTTP routes map cleanly
/// to 400/404/409/500 without depending on concrete `bonds/matter` types (`INV-SEC2`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MatterPortError {
    InvalidRequest(String),
    NotFound(String),
    Conflict(String),
    Backend(String),
}

/// Narrow Ring 3 port for OpenMatter (Reactive IM Channels + Proactive Autonomous Deployments)
/// without coupling `api.rs` or `controller.rs` to concrete `bonds/matter` internals (`INV-SEC2`).
#[async_trait]
pub trait MatterBondPort: Send + Sync {
    async fn ingest_inbound(
        &self,
        workspace_id: &str,
        payload: serde_json::Value,
        now_ms: i64,
    ) -> Result<serde_json::Value, String>;

    async fn dispatch_outbound(
        &self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<serde_json::Value, String>;

    async fn create_deployment(
        &self,
        _workspace_id: &str,
        _payload: serde_json::Value,
        _now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn list_deployments(
        &self,
        _workspace_id: &str,
        _query: serde_json::Value,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn get_deployment(
        &self,
        _workspace_id: &str,
        _deployment_id: &str,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn update_deployment(
        &self,
        _workspace_id: &str,
        _deployment_id: &str,
        _payload: serde_json::Value,
        _now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn pause_deployment(
        &self,
        _workspace_id: &str,
        _deployment_id: &str,
        _now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn unpause_deployment(
        &self,
        _workspace_id: &str,
        _deployment_id: &str,
        _now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn archive_deployment(
        &self,
        _workspace_id: &str,
        _deployment_id: &str,
        _now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn run_deployment(
        &self,
        _workspace_id: &str,
        _deployment_id: &str,
        _now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn tick_deployments(
        &self,
        _workspace_id: &str,
        _now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn list_deployment_runs(
        &self,
        _workspace_id: &str,
        _query: serde_json::Value,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }

    async fn get_deployment_run(
        &self,
        _workspace_id: &str,
        _run_id: &str,
    ) -> Result<serde_json::Value, MatterPortError> {
        Err(MatterPortError::Backend(
            "matter deployments unsupported on this port".to_string(),
        ))
    }
}

/// Narrow Ring 3 port for shielded Server Tools (`web_fetch`, `web_search`) without coupling
/// `api.rs` or `controller.rs` to concrete `openma-bond-server-tool` internals.
#[async_trait]
pub trait ServerToolBondPort: Send + Sync {
    async fn invoke(
        &self,
        req: openma_core::bonds::ServerToolRequest,
    ) -> openma_core::bonds::ServerToolResponse;
}

/// Governance / Billing Admission Hook trigger point (decouples commercial wallets & custom policy
/// engines from the open-source kernel; Issue #451 / PR #746).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdmissionAction {
    CreateSession,
    SubmitUserInput,
    ModelInferenceStep,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AdmissionCheckContext {
    pub workspace_id: String,
    pub session_id: Option<String>,
    pub action: AdmissionAction,
    pub projected_cost_picodollars: u64,
}

/// Pluggable Ring 3 Admission Hook port evaluated before session creation, user input admission,
/// and LLM inference steps (`budget_reached` guardrail).
#[async_trait]
pub trait AdmissionHookPort: Send + Sync {
    async fn check_admission(
        &self,
        ctx: &AdmissionCheckContext,
    ) -> openma_core::metering::AdmissionDecision;
}

/// Request passed across the narrow Ring 3 `AcpHarnessPort` boundary (`INV-S33`, `INV-SEC2`).
#[derive(Debug, Clone)]
pub struct AcpHarnessPortRequest {
    pub workspace_root: String,
    pub session_id: String,
    pub spec: AcpHarnessSpec,
    pub shield_level: ShieldLevel,
    pub prompt_text: String,
    pub recovery_context: Option<String>,
    pub mcp_servers: Vec<serde_json::Value>,
    pub mcp_receipt: Option<serde_json::Value>,
    pub runtime_env: BTreeMap<String, String>,
    pub turn_timeout: Duration,
}

/// Live stream item pushed by an external ACP Sandbox Harness child during a turn.
#[derive(Debug, Clone)]
pub enum AcpHarnessPortStreamEvent {
    AgentMessageDelta(String),
    AgentThoughtDelta(String),
    ToolCall {
        call_id: String,
        name: String,
        kind: String,
        raw_input: serde_json::Value,
    },
    ToolCallUpdate {
        call_id: String,
        status: String,
        raw_output: serde_json::Value,
        text: Option<String>,
    },
    ShieldDecision {
        call_id: String,
        tool_name: String,
        allowed: bool,
        reason: String,
    },
}

#[derive(Debug, Clone, Default)]
pub struct AcpHarnessPortUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
}

#[derive(Debug, Clone)]
pub struct AcpHarnessPortToolCall {
    pub call_id: String,
    pub name: String,
    pub kind: String,
    pub raw_input: serde_json::Value,
    pub status: Option<String>,
    pub raw_output: Option<serde_json::Value>,
    pub output_text: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AcpHarnessPortShieldDenial {
    pub call_id: String,
    pub tool_name: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct AcpHarnessPortOutput {
    pub assistant_text: String,
    pub thinking_text: String,
    pub tool_calls: Vec<AcpHarnessPortToolCall>,
    pub shield_denials: Vec<AcpHarnessPortShieldDenial>,
    pub stop_reason: String,
    pub acp_session_id: Option<String>,
    pub resumed_native_session: bool,
    pub recovery_context_injected: bool,
    pub usage: AcpHarnessPortUsage,
    pub child_reaped: bool,
}

/// Narrow Ring 3 port decoupling `EpisodeController` from the concrete `bonds/acp-harness` Outer Bond.
#[async_trait]
pub trait AcpHarnessPort: Send + Sync {
    async fn run_turn(
        &self,
        req: AcpHarnessPortRequest,
        cancel_rx: watch::Receiver<bool>,
        stream_tx: Option<mpsc::UnboundedSender<AcpHarnessPortStreamEvent>>,
    ) -> Result<AcpHarnessPortOutput, String>;
}
