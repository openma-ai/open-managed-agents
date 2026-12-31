//! Composition-root adapters bridging concrete Outer Ring Bond crates (`bonds/env-local`,
//! `bonds/mcp`, `bonds/code-mode`, `bonds/matter`, and remote language-agnostic HTTP
//! Environment Bonds such as `bonds/env-bond-ts`) to Ring 3 runtime ports (`crate::ports`).

#[cfg(feature = "bond-env-local")]
use std::path::PathBuf;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(any(feature = "bond-env-local", feature = "bond-mcp"))]
use std::time::Instant;
use std::time::Duration;

use async_trait::async_trait;
#[cfg(feature = "bond-code-mode")]
use openma_bond_code_mode::{DurableCodeExecutor, parse_code_mode_script};
#[cfg(feature = "bond-env-local")]
use openma_bond_env_local::{
    LocalEnvironmentBond, LocalLayerCache, SpeculativeHsMode, execute_bash_batch_speculative,
    execute_readonly_staging_command,
};
#[cfg(feature = "bond-matter")]
use openma_bond_matter::{
    CreateMatterDeploymentInput, InboundMatterMessage, ListDeploymentRunsFilter,
    ListDeploymentsFilter, MatterChannelBridge, MatterChannelStore, MatterDeploymentError,
    MatterDeploymentService, MatterDeploymentTriggerContext, MatterPlatformClient, MatterStore,
    UpdateMatterDeploymentInput, deployment_to_wire_json, run_to_wire_json,
};
#[cfg(feature = "bond-mcp")]
use openma_bond_mcp::{
    EnvAndConfigCredentialProvider, McpBondStore, McpCredentialProvider, McpDiscoveryState,
    McpToolDefinition, build_compact_catalog_index, diff_frozen_and_live_tools, search_mcp_tools,
};
#[cfg(feature = "bond-server-tool")]
use openma_bond_server_tool::{
    ServerToolExecutor, ServerToolPolicy, UnconfiguredSearchBackend,
};
use openma_core::bonds::{EnvironmentBondRequest, EnvironmentBondResponse};
#[cfg(feature = "bond-server-tool")]
use openma_core::bonds::{ServerToolRequest, ServerToolResponse};
use openma_core::egress::{
    CompiledSandboxFirewall, SandboxEgressCapabilities, WorkerChannelVaultRef,
    sign_worker_rpc_headers,
};
use openma_core::pomdp::{Action, Observation};
#[cfg(feature = "bond-mcp")]
use openma_core::protocol::SessionEventRecord;
#[cfg(any(feature = "bond-mcp", feature = "bond-code-mode", feature = "bond-matter"))]
use openma_storage::ThreadKey;
#[cfg(any(feature = "bond-code-mode", feature = "bond-matter"))]
use openma_storage::StoragePort;
#[cfg(feature = "bond-mcp")]
use tokio::sync::Notify;

use crate::ports::{
    EnvironmentBondFactory, EnvironmentSession, MaterializedLayerSummary,
    ProvisionedEnvironmentSession, SandboxEgressAttachment,
};
#[cfg(feature = "bond-code-mode")]
use crate::ports::CodeModeBondPort;
#[cfg(feature = "bond-matter")]
use crate::ports::{MatterBondPort, MatterPortError};
#[cfg(feature = "bond-mcp")]
use crate::ports::{McpBondPort, McpCatalogSnapshot};
#[cfg(feature = "bond-server-tool")]
use crate::ports::ServerToolBondPort;
#[cfg(feature = "bond-acp-harness")]
use crate::ports::{
    AcpHarnessPort, AcpHarnessPortOutput, AcpHarnessPortRequest, AcpHarnessPortShieldDenial,
    AcpHarnessPortStreamEvent, AcpHarnessPortToolCall, AcpHarnessPortUsage,
};
use crate::vault::VaultService;

#[cfg(feature = "bond-env-local")]
mod env_local_adapter {
    use super::*;

struct LocalEnvSessionAdapter {
    bond: LocalEnvironmentBond,
    speculative_hs: SpeculativeHsMode,
}

#[async_trait]
impl EnvironmentSession for LocalEnvSessionAdapter {
    fn root_display(&self) -> String {
        self.bond.root().display().to_string()
    }

    fn lease_epoch(&self) -> u64 {
        self.bond.lease_epoch()
    }

    fn lease_state_label(&self) -> String {
        format!("{:?}", self.bond.lease_state().instance_state)
    }

    async fn step_async(&self, action: &Action, default_timeout: Duration) -> Observation {
        self.bond.step_async(action, default_timeout).await
    }

    fn release_and_tombstone(&self) -> Result<(), String> {
        self.bond.release_and_tombstone()
    }

    async fn try_execute_speculative_bash_batch(
        &self,
        actions: &[Action],
        default_timeout: Duration,
    ) -> Option<Vec<Observation>> {
        if self.speculative_hs == SpeculativeHsMode::Disabled || actions.len() <= 1 {
            return None;
        }
        let (obs, _report) = execute_bash_batch_speculative(
            self.bond.root(),
            actions,
            self.speculative_hs,
            default_timeout,
            None,
        )
        .await;
        Some(obs)
    }

    async fn step_readonly_staging_async(
        &self,
        action: &Action,
        default_timeout: Duration,
    ) -> Observation {
        execute_readonly_staging_command(self.bond.root(), action, default_timeout).await
    }
}

/// Adapts `bonds/env-local` (`LocalEnvironmentBond` + Single-Flight `LocalLayerCache`)
/// to `EnvironmentBondFactory`.
#[derive(Clone)]
pub struct LocalEnvironmentBondFactory {
    workdir_root: PathBuf,
    speculative_hs: SpeculativeHsMode,
    layer_cache: Arc<LocalLayerCache>,
}

impl std::fmt::Debug for LocalEnvironmentBondFactory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalEnvironmentBondFactory")
            .field("workdir_root", &self.workdir_root)
            .field("speculative_hs", &self.speculative_hs)
            .field("buildkit_available", &self.layer_cache.buildkit_available())
            .finish()
    }
}

impl LocalEnvironmentBondFactory {
    pub fn new(workdir_root: PathBuf) -> Self {
        let cache_root = workdir_root.join(".openma_layer_cache");
        let layer_cache = Arc::new(LocalLayerCache::from_env(cache_root));
        Self {
            workdir_root,
            speculative_hs: SpeculativeHsMode::Disabled,
            layer_cache,
        }
    }

    /// Overrides the shared Single-Flight `LocalLayerCache` (e.g. to inject a custom
    /// `BuildKitAndSnapshotExecutor` or deterministic test `LayerMaterializer`).
    pub fn with_layer_cache(mut self, layer_cache: Arc<LocalLayerCache>) -> Self {
        self.layer_cache = layer_cache;
        self
    }

    pub fn layer_cache(&self) -> &Arc<LocalLayerCache> {
        &self.layer_cache
    }

    /// Opt-in Ring 4 `hS` speculative CoW bash execution mode (default: `Disabled`).
    pub fn with_speculative_hs(mut self, mode: SpeculativeHsMode) -> Self {
        self.speculative_hs = mode;
        self
    }
}

#[async_trait]
impl EnvironmentBondFactory for LocalEnvironmentBondFactory {
    fn provision_and_claim(
        &self,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Arc<dyn EnvironmentSession>, String> {
        let dir = self.workdir_root.join(format!("{session_id}_{thread_id}"));
        let bond = LocalEnvironmentBond::provision_and_claim(dir)?;
        Ok(Arc::new(LocalEnvSessionAdapter {
            bond,
            speculative_hs: self.speculative_hs,
        }))
    }

    fn sandbox_native_available(&self) -> bool {
        self.layer_cache.sandbox_native_available()
    }

    fn buildkit_available(&self) -> bool {
        self.layer_cache.buildkit_available()
    }

    fn egress_capabilities(&self) -> openma_core::egress::SandboxEgressCapabilities {
        // Local subprocess has no OS network namespace firewall; honestly report Unsupported!
        openma_core::egress::SandboxEgressCapabilities::default()
    }

    async fn provision_and_claim_with_plan(
        &self,
        session_id: &str,
        thread_id: &str,
        plan: Option<&openma_core::env_layers::EnvLayerStackPlan>,
    ) -> Result<ProvisionedEnvironmentSession, String> {
        self.provision_and_claim_with_egress(session_id, thread_id, plan, None)
            .await
    }

    async fn provision_and_claim_with_egress(
        &self,
        session_id: &str,
        thread_id: &str,
        plan: Option<&openma_core::env_layers::EnvLayerStackPlan>,
        egress: Option<SandboxEgressAttachment>,
    ) -> Result<ProvisionedEnvironmentSession, String> {
        let dir = self.workdir_root.join(format!("{session_id}_{thread_id}"));
        let egress_env = egress.map(|e| e.egress_env).unwrap_or_default();
        match plan {
            Some(p) => {
                let bond = LocalEnvironmentBond::provision_with_layer_plan(
                    dir,
                    &self.layer_cache,
                    p,
                )
                .await?
                .with_egress_env(egress_env);
                let backend = bond.prep_backend();
                let (artifact_ref, layers_built, layers_hit, single_flight_joins) =
                    match bond.resolved_layers() {
                        Some(rl) => (
                            Some(rl.top_artifact.artifact_ref.clone()),
                            rl.layers_built,
                            rl.layers_hit,
                            rl.single_flight_joins,
                        ),
                        None => (None, 0, 0, 0),
                    };
                Ok(ProvisionedEnvironmentSession {
                    session: Arc::new(LocalEnvSessionAdapter {
                        bond,
                        speculative_hs: self.speculative_hs,
                    }),
                    backend,
                    artifact_ref,
                    layers_built,
                    layers_hit,
                    single_flight_joins,
                })
            }
            None => {
                let bond = LocalEnvironmentBond::provision_and_claim(dir)?
                    .with_egress_env(egress_env);
                Ok(ProvisionedEnvironmentSession {
                    session: Arc::new(LocalEnvSessionAdapter {
                        bond,
                        speculative_hs: self.speculative_hs,
                    }),
                    backend: openma_core::env_layers::EnvPrepBackend::DirectLive,
                    artifact_ref: None,
                    layers_built: 0,
                    layers_hit: 0,
                    single_flight_joins: 0,
                })
            }
        }
    }

    async fn materialize_layer_plan(
        &self,
        plan: &openma_core::env_layers::EnvLayerStackPlan,
    ) -> Result<MaterializedLayerSummary, String> {
        if plan.skip_layer_cache {
            return Ok(MaterializedLayerSummary {
                backend: openma_core::env_layers::EnvPrepBackend::DirectLive,
                artifact_ref: format!("direct://{}", plan.top_layer_key),
                layers_built: 0,
                layers_hit: 0,
                single_flight_joins: 0,
            });
        }
        let resolved = self.layer_cache.resolve_layer_stack(plan).await?;
        Ok(MaterializedLayerSummary {
            backend: resolved.backend_used,
            artifact_ref: resolved.top_artifact.artifact_ref,
            layers_built: resolved.layers_built,
            layers_hit: resolved.layers_hit,
            single_flight_joins: resolved.single_flight_joins,
        })
    }

    fn invalidate_layer(&self, layer_key: &str) -> bool {
        self.layer_cache.invalidate_gone(layer_key)
    }
}
}
#[cfg(feature = "bond-env-local")]
pub use env_local_adapter::LocalEnvironmentBondFactory;

#[cfg(feature = "bond-mcp")]
mod mcp_adapter {
    use super::*;

/// Adapts `bonds/mcp` (`McpBondStore`) to Ring 3's narrow `McpBondPort`.
pub struct McpBondPortAdapter {
    store: Arc<dyn McpBondStore>,
}

impl McpBondPortAdapter {
    pub fn new(store: Arc<dyn McpBondStore>) -> Self {
        Self { store }
    }
}

#[async_trait]
impl McpBondPort for McpBondPortAdapter {
    async fn register_session_servers_pending(
        &self,
        key: &ThreadKey,
        servers: &[serde_json::Value],
        now_ms: i64,
    ) -> bool {
        let mut armed = false;
        for entry in servers {
            let (name, route, mut transport) = if let Some(s) = entry.as_str() {
                (s.to_string(), "cloud".to_string(), serde_json::json!({}))
            } else if let Some(name) = entry.get("name").and_then(|v| v.as_str()) {
                let route = entry
                    .get("route")
                    .and_then(|v| v.as_str())
                    .unwrap_or("cloud")
                    .to_string();
                let transport = entry
                    .get("transport")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                (name.to_string(), route, transport)
            } else {
                continue;
            };
            if let Some(obj) = transport.as_object_mut() {
                obj.entry("__route".to_string())
                    .or_insert_with(|| serde_json::Value::String(route.clone()));
            }
            if self
                .store
                .register_server_pending(key, &route, &name, &transport, now_ms)
                .await
                .is_ok()
            {
                armed = true;
            }
        }
        armed
    }

    async fn load_thread_catalog(
        &self,
        key: &ThreadKey,
        now_ms: i64,
        grace_window: Duration,
        mcp_wake: &Notify,
        mcp_ready_notify: &Notify,
    ) -> McpCatalogSnapshot {
        let Ok(mut states) = self.store.list_thread_mcp_states(key).await else {
            return McpCatalogSnapshot::default();
        };
        if states.is_empty() {
            return McpCatalogSnapshot::default();
        }

        // 1. Trigger non-blocking reprobe for degraded/cooldown-expired servers while preserving frozen prefix
        let mut armed_reprobe = false;
        for st in &states {
            let route = st
                .transport_json
                .get("__route")
                .or_else(|| st.transport_json.get("route"))
                .and_then(|v| v.as_str())
                .unwrap_or("cloud");
            if st.needs_reprobe
                && !st.should_skip_probe(now_ms)
                && st.status != McpDiscoveryState::Pending
                && self
                    .store
                    .enqueue_reprobe(key, route, &st.server_name, now_ms)
                    .await
                    .is_ok()
            {
                armed_reprobe = true;
            }
        }
        if armed_reprobe {
            mcp_wake.notify_one();
            if let Ok(refreshed) = self.store.list_thread_mcp_states(key).await {
                states = refreshed;
            }
        }

        // 2. First-turn warmup grace window (ADR 0091)
        let deadline = Instant::now() + grace_window;
        while states.iter().any(|s| s.status == McpDiscoveryState::Pending) {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let wait = remaining.min(Duration::from_millis(25));
            tokio::select! {
                _ = mcp_ready_notify.notified() => {}
                _ = tokio::time::sleep(wait) => {}
            }
            if let Ok(refreshed) = self.store.list_thread_mcp_states(key).await {
                states = refreshed;
            } else {
                break;
            }
        }

        // 3. Batch-load content-addressed schemas by frozen_schema_sha256 (Prompt Cache safe!)
        let mut snapshot = McpCatalogSnapshot::default();
        let mut server_tools: Vec<(String, Vec<McpToolDefinition>)> = Vec::new();
        for st in states {
            let route = st
                .transport_json
                .get("__route")
                .or_else(|| st.transport_json.get("route"))
                .and_then(|v| v.as_str())
                .unwrap_or("cloud")
                .to_string();
            snapshot.server_routes.insert(st.server_name.clone(), route);
            let mut frozen_defs_for_drift: Option<Vec<McpToolDefinition>> = None;
            if let Some(sha) = st.effective_schema_sha256() {
                snapshot
                    .frozen_hashes
                    .insert(st.server_name.clone(), sha.to_string());
                if let Ok(Some(schema_rec)) = self.store.get_tool_schema(&key.workspace_id, sha).await
                    && let Ok(defs) =
                        serde_json::from_str::<Vec<McpToolDefinition>>(&schema_rec.tools_json)
                {
                    frozen_defs_for_drift = Some(defs.clone());
                    server_tools.push((st.server_name.clone(), defs));
                }
            }
            // uPOMDP Prior Drift signal: if live `schema_sha256` diverged from `frozen_schema_sha256`
            // within the same Compaction window, keep frozen prefix intact (0 Prompt Cache bust)
            // and emit a concise tail drift notice so Belief reflects added/removed/modified tools!
            if let (Some(frozen_sha), Some(live_sha), Some(frozen_defs)) = (
                st.frozen_schema_sha256.as_deref(),
                st.schema_sha256.as_deref(),
                frozen_defs_for_drift.as_deref(),
            ) && frozen_sha != live_sha
                && let Ok(Some(live_rec)) = self
                    .store
                    .get_tool_schema(&key.workspace_id, live_sha)
                    .await
                && let Ok(live_defs) =
                    serde_json::from_str::<Vec<McpToolDefinition>>(&live_rec.tools_json)
            {
                let drift = diff_frozen_and_live_tools(frozen_defs, &live_defs);
                if !drift.is_empty() {
                    snapshot.has_schema_drift = true;
                    snapshot.availability_notices.push(format!(
                        "[mcp:{} schema drifted since window freeze (added={:?}, removed={:?}, modified={:?}); frozen tool declarations preserved until compaction]",
                        st.server_name, drift.added, drift.removed, drift.modified
                    ));
                }
            }
            match st.status {
                McpDiscoveryState::Ready | McpDiscoveryState::Uninitialized => {}
                McpDiscoveryState::Pending => {
                    snapshot.availability_notices.push(format!(
                        "[mcp:{} discovery warmup still pending after grace window]",
                        st.server_name
                    ));
                }
                McpDiscoveryState::ConnectionFailed => {
                    snapshot.availability_notices.push(format!(
                        "[mcp:{} temporarily unreachable ({}); frozen schema prefix preserved]",
                        st.server_name,
                        st.error_message.as_deref().unwrap_or("connection_failed")
                    ));
                }
                McpDiscoveryState::AuthFailed => {
                    snapshot.availability_notices.push(format!(
                        "[mcp:{} authentication failed ({}); refresh credentials]",
                        st.server_name,
                        st.error_message.as_deref().unwrap_or("auth_failed")
                    ));
                }
            }
        }
        let compact = build_compact_catalog_index(&server_tools);
        snapshot.index = compact
            .into_iter()
            .filter_map(|e| serde_json::to_value(e).ok())
            .collect();
        snapshot.opaque_catalog_json =
            serde_json::to_value(&server_tools).unwrap_or(serde_json::Value::Null);
        snapshot
    }

    async fn bump_call_demand(
        &self,
        workspace_id: &str,
        session_id: &str,
        route: &str,
        now_ms: i64,
    ) {
        let _ = self
            .store
            .bump_call_demand(workspace_id, session_id, route, now_ms)
            .await;
    }

    fn search_tools(
        &self,
        catalog: &mut McpCatalogSnapshot,
        query: &str,
        limit: usize,
    ) -> Vec<serde_json::Value> {
        let servers: Vec<(String, Vec<McpToolDefinition>)> =
            serde_json::from_value(catalog.opaque_catalog_json.clone()).unwrap_or_default();
        let matches = search_mcp_tools(&servers, query, limit);
        let mut unlocked = Vec::with_capacity(matches.len());
        for (srv, def) in matches {
            let fq = format!("{srv}::{}", def.name);
            let entry = serde_json::json!({
                "server_name": srv,
                "tool": def
            });
            if !catalog.activated_tools.iter().any(|x| x == &fq) {
                catalog.activated_tools.push(fq);
                catalog.unlocked_tools.push(entry.clone());
            }
            unlocked.push(entry);
        }
        unlocked
    }

    fn restore_activated_from_events(
        &self,
        catalog: &mut McpCatalogSnapshot,
        events: &[SessionEventRecord],
    ) {
        let servers: Vec<(String, Vec<McpToolDefinition>)> =
            serde_json::from_value(catalog.opaque_catalog_json.clone()).unwrap_or_default();
        if servers.is_empty() {
            return;
        }
        let mut by_fq: std::collections::BTreeMap<String, (String, McpToolDefinition)> =
            std::collections::BTreeMap::new();
        for (srv, defs) in servers {
            for def in defs {
                let fq = format!("{srv}::{}", def.name);
                by_fq.insert(fq, (srv.clone(), def));
            }
        }

        let mut push_fq = |fq: &str| {
            if catalog.activated_tools.iter().any(|x| x == fq) {
                return;
            }
            if let Some((srv, def)) = by_fq.get(fq) {
                catalog.activated_tools.push(fq.to_string());
                catalog.unlocked_tools.push(serde_json::json!({
                    "server_name": srv,
                    "tool": def
                }));
            }
        };

        for ev in events {
            if ev.event_type != "agent.tool_result" {
                continue;
            }
            if ev.payload.get("name").and_then(|v| v.as_str()) != Some("tool_search") {
                continue;
            }
            let Some(obs_payload) = ev.payload.get("observation").and_then(|o| {
                o.get("Deterministic")
                    .and_then(|d| d.get("payload"))
                    .or_else(|| o.get("payload"))
            }) else {
                continue;
            };
            if let Some(arr) = obs_payload.get("activated_tools").and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(fq) = item.as_str() {
                        push_fq(fq);
                    }
                }
            } else if let Some(matches) = obs_payload.get("matches").and_then(|v| v.as_array()) {
                for m in matches {
                    if let (Some(srv), Some(tname)) = (
                        m.get("server_name").and_then(|v| v.as_str()),
                        m.get("tool")
                            .and_then(|t| t.get("name"))
                            .and_then(|v| v.as_str()),
                    ) {
                        push_fq(&format!("{srv}::{tname}"));
                    }
                }
            }
        }
    }

    async fn advance_compaction_window(&self, key: &ThreadKey, now_ms: i64) -> bool {
        let Ok(states) = self.store.list_thread_mcp_states(key).await else {
            return false;
        };
        if states.is_empty() {
            return false;
        }
        let mut routes: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
        for st in &states {
            let route = st
                .transport_json
                .get("__route")
                .or_else(|| st.transport_json.get("route"))
                .and_then(|v| v.as_str())
                .unwrap_or("cloud")
                .to_string();
            routes.insert(route);
        }
        let mut iter = routes.into_iter();
        let Some(first_route) = iter.next() else {
            return false;
        };
        if self
            .store
            .advance_compaction_window(key, &first_route, now_ms)
            .await
            .is_err()
        {
            return false;
        }
        for extra_route in iter {
            let _ = self
                .store
                .bump_call_demand(&key.workspace_id, &key.session_id, &extra_route, now_ms)
                .await;
        }
        true
    }

    async fn invalidate_credentials(
        &self,
        workspace_id: &str,
        session_id: &str,
        route: &str,
        server_name: &str,
        now_ms: i64,
    ) -> bool {
        self.store
            .invalidate_credentials(workspace_id, session_id, route, server_name, now_ms)
            .await
            .is_ok()
    }
}

/// Composition-root `McpCredentialProvider` resolving encrypted `vault_ref` secrets
/// (`{ "vault_id": "...", "credential_id": "..." }`) just-in-time via Ring 3 `VaultService`
/// (with authoritative `__workspace_id` stamped by `McpBondWorker` to prevent cross-tenant spoofing),
/// falling back cleanly to `EnvAndConfigCredentialProvider` when `vault_ref` is absent.
pub struct VaultMcpCredentialProvider {
    vault: Arc<VaultService>,
}

impl VaultMcpCredentialProvider {
    pub fn new(vault: Arc<VaultService>) -> Self {
        Self { vault }
    }
}

#[async_trait]
impl McpCredentialProvider for VaultMcpCredentialProvider {
    async fn resolve_headers(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
    ) -> Result<std::collections::BTreeMap<String, String>, String> {
        let mut headers = EnvAndConfigCredentialProvider::new()
            .resolve_headers(server_name, transport_config)
            .await?;
        if let Some(vref) = transport_config.get("vault_ref") {
            let workspace_id = transport_config
                .get("__workspace_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "missing authoritative __workspace_id for vault_ref MCP credential resolution"
                        .to_string()
                })?;
            let vault_id = vref
                .get("vault_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "vault_ref missing vault_id".to_string())?;
            let credential_id = vref
                .get("credential_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "vault_ref missing credential_id".to_string())?;
            let vault_headers = self
                .vault
                .resolve_http_headers(workspace_id, vault_id, credential_id)
                .await?;
            for (k, v) in vault_headers {
                headers.insert(k, v);
            }
        }
        Ok(headers)
    }
}
}
#[cfg(feature = "bond-mcp")]
pub use mcp_adapter::{McpBondPortAdapter, VaultMcpCredentialProvider};

/// Zero-dep RFC 4648 base64 encoder for language-agnostic Environment Bond `write_file`.
fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

use crate::generated::environment_bond_lease_v1 as remote_ebl;
use crate::generated::environment_bond_lease_v1_tokio as remote_ebl_tokio;

#[derive(Debug, Clone, Default)]
struct RemoteLeaseOpaques;

impl remote_ebl::OpaqueTypes for RemoteLeaseOpaques {
    type ResolvedArtifact = String;
}

/// Remote HTTP/CRI Environment Bond session speaking OpenMA v2's language-agnostic
/// `POST /v1/env-bond` protocol, formally driven by ILVM `environment_bond_lease_v1_tokio`.
#[derive(Default)]
struct RemoteLeaseState {
    machine: remote_ebl::Machine<RemoteLeaseOpaques>,
    instance_id: Option<String>,
    runtime_epoch: u64,
}


pub struct RemoteEnvironmentSession {
    http: reqwest::Client,
    endpoint_url: String,
    template_id: String,
    workspace_id: String,
    session_id: String,
    owner_id: String,
    layer_plan: Option<openma_core::env_layers::EnvLayerStackPlan>,
    network_policy: Option<openma_core::egress::EnvironmentNetworkPolicy>,
    compiled_firewall: Option<CompiledSandboxFirewall>,
    egress_env: BTreeMap<String, String>,
    worker_vault: Option<(Arc<VaultService>, WorkerChannelVaultRef)>,
    lease_state: Mutex<RemoteLeaseState>,
    provision_gate: tokio::sync::Mutex<()>,
}

struct RemoteLeaseAsyncPort<'a> {
    session: &'a RemoteEnvironmentSession,
    instance_id: Mutex<Option<String>>,
    runtime_epoch: std::sync::atomic::AtomicU64,
    last_error: Mutex<Option<String>>,
}

impl<'a> remote_ebl_tokio::EnvironmentBondLeaseAsyncPort<RemoteLeaseOpaques>
    for RemoteLeaseAsyncPort<'a>
{
    async fn execute<'b>(
        &'b self,
        effect: remote_ebl::Effect<RemoteLeaseOpaques>,
        _state: &'b remote_ebl::EnvironmentBondLease<RemoteLeaseOpaques>,
    ) -> remote_ebl::EffectOutcome<RemoteLeaseOpaques> {
        match effect {
                remote_ebl::Effect::ResolveLayerStack => {
                    let Some(ref plan) = self.session.layer_plan else {
                        return remote_ebl::EffectOutcome::Rejected;
                    };
                    let req = EnvironmentBondRequest::ResolveLayerStack {
                        workspace_id: self.session.workspace_id.clone(),
                        strategy: plan.strategy,
                        sandbox_native_available: Some(plan.sandbox_native_available),
                        buildkit_available: Some(plan.buildkit_available),
                        plan: plan.clone(),
                    };
                    match self.session.post_op(&req).await {
                        Ok(EnvironmentBondResponse::Ok { payload, .. }) => {
                            let art = payload
                                .get("artifact_ref")
                                .and_then(|v| v.as_str())
                                .unwrap_or(&plan.top_layer_key)
                                .to_string();
                            remote_ebl::EffectOutcome::ResolveLayerStackOk(art)
                        }
                        Ok(EnvironmentBondResponse::Rejected { code, message }) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(format!("resolve_layer_stack rejected ({code}): {message}"));
                            remote_ebl::EffectOutcome::Rejected
                        }
                        Ok(EnvironmentBondResponse::Ambiguous { reason }) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(format!("resolve_layer_stack ambiguous: {reason}"));
                            remote_ebl::EffectOutcome::Ambiguous
                        }
                        Err(err) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(err);
                            remote_ebl::EffectOutcome::Ambiguous
                        }
                    }
                }
                remote_ebl::Effect::ProvisionInstance { artifact } => {
                    let req = EnvironmentBondRequest::Provision {
                        template_id: self.session.template_id.clone(),
                        workspace_id: self.session.workspace_id.clone(),
                        session_id: self.session.session_id.clone(),
                        mount_memory_stores: Vec::new(),
                        prep_strategy: self.session.layer_plan.as_ref().map(|p| p.strategy),
                        layer_plan: None,
                        resolved_artifact_ref: artifact,
                        network_policy: self.session.network_policy.clone(),
                        compiled_firewall: self.session.compiled_firewall.clone().map(Box::new),
                        egress_env: self.session.egress_env.clone(),
                    };
                    match self.session.post_op(&req).await {
                        Ok(EnvironmentBondResponse::Ok { instance_id, .. }) => {
                            *self.instance_id.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(instance_id);
                            remote_ebl::EffectOutcome::ProvisionInstanceOk(true)
                        }
                        Ok(EnvironmentBondResponse::Rejected { code, message }) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(format!("provision rejected ({code}): {message}"));
                            remote_ebl::EffectOutcome::Rejected
                        }
                        Ok(EnvironmentBondResponse::Ambiguous { reason }) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(format!("provision ambiguous: {reason}"));
                            remote_ebl::EffectOutcome::Ambiguous
                        }
                        Err(err) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(err);
                            remote_ebl::EffectOutcome::Ambiguous
                        }
                    }
                }
                remote_ebl::Effect::CasClaimEnvLease => {
                    let Some(instance_id) =
                        self.instance_id.lock().unwrap_or_else(|e| e.into_inner()).clone()
                    else {
                        return remote_ebl::EffectOutcome::Rejected;
                    };
                    let expected_epoch = self
                        .runtime_epoch
                        .load(std::sync::atomic::Ordering::SeqCst);
                    let req = EnvironmentBondRequest::ClaimLease {
                        instance_id,
                        expected_epoch,
                        owner_id: self.session.owner_id.clone(),
                        ttl_ms: 60_000,
                    };
                    match self.session.post_op(&req).await {
                        Ok(EnvironmentBondResponse::Ok { epoch, .. }) => {
                            self.runtime_epoch
                                .store(epoch, std::sync::atomic::Ordering::SeqCst);
                            remote_ebl::EffectOutcome::CasClaimEnvLeaseOk(true)
                        }
                        Ok(EnvironmentBondResponse::Rejected { code, message }) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(format!("claim_lease rejected ({code}): {message}"));
                            remote_ebl::EffectOutcome::Rejected
                        }
                        Ok(EnvironmentBondResponse::Ambiguous { reason }) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(format!("claim_lease ambiguous: {reason}"));
                            remote_ebl::EffectOutcome::Ambiguous
                        }
                        Err(err) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(err);
                            remote_ebl::EffectOutcome::Ambiguous
                        }
                    }
                }
                remote_ebl::Effect::CasRenewEnvLease => {
                    remote_ebl::EffectOutcome::CasRenewEnvLeaseOk(true)
                }
                remote_ebl::Effect::RotateTokenRevoked => {
                    remote_ebl::EffectOutcome::RotateTokenRevokedOk(true)
                }
                remote_ebl::Effect::SnapshotWorkspace => {
                    remote_ebl::EffectOutcome::SnapshotWorkspaceOk(true)
                }
                remote_ebl::Effect::HydrateWorkspace => {
                    remote_ebl::EffectOutcome::HydrateWorkspaceOk(true)
                }
                remote_ebl::Effect::DestroyInstance => {
                    remote_ebl::EffectOutcome::DestroyInstanceOk(true)
                }
                remote_ebl::Effect::ProbeInstanceHealth => {
                    remote_ebl::EffectOutcome::ProbeInstanceHealthOk(true)
                }
        }
    }
}

fn extract_url_path_for_signing(endpoint_url: &str) -> String {
    if let Some(pos) = endpoint_url.find("://") {
        let rest = &endpoint_url[pos + 3..];
        if let Some(slash) = rest.find('/') {
            let tail = &rest[slash..];
            return tail.split(['?', '#']).next().unwrap_or("/").to_string();
        }
        return "/".to_string();
    }
    endpoint_url
        .split(['?', '#'])
        .next()
        .unwrap_or("/")
        .to_string()
}

async fn send_signed_env_bond_post(
    http: &reqwest::Client,
    endpoint_url: &str,
    req: &EnvironmentBondRequest,
    worker_vault: Option<&(Arc<VaultService>, WorkerChannelVaultRef)>,
) -> Result<EnvironmentBondResponse, String> {
    let body_bytes =
        serde_json::to_vec(req).map_err(|e| format!("remote env-bond JSON encode error: {e}"))?;
    let mut builder = http
        .post(endpoint_url)
        .header("content-type", "application/json");
    if let Some((vault, vault_ref)) = worker_vault {
        let key = vault.resolve_worker_hmac_key(vault_ref).await?;
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let mut nonce_raw = [0u8; 16];
        getrandom::getrandom(&mut nonce_raw)
            .map_err(|e| format!("worker nonce entropy failed: {e}"))?;
        let nonce = hex::encode(nonce_raw);
        let path = extract_url_path_for_signing(endpoint_url);
        let sig_headers =
            sign_worker_rpc_headers(&key, now_ms, &nonce, "POST", &path, &body_bytes);
        for (k, v) in sig_headers {
            builder = builder.header(k, v);
        }
    }
    let resp = builder
        .body(body_bytes)
        .send()
        .await
        .map_err(|e| format!("remote env-bond HTTP error: {e}"))?;
    if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
        let text = resp.text().await.unwrap_or_default();
        return Ok(EnvironmentBondResponse::Rejected {
            code: "WORKER_AUTH_UNAUTHORIZED".to_string(),
            message: if text.is_empty() {
                "worker rejected Control Plane Vault HMAC signature".to_string()
            } else {
                text
            },
        });
    }
    resp.json::<EnvironmentBondResponse>()
        .await
        .map_err(|e| format!("remote env-bond JSON decode error: {e}"))
}

impl RemoteEnvironmentSession {
    async fn post_op(
        &self,
        req: &EnvironmentBondRequest,
    ) -> Result<EnvironmentBondResponse, String> {
        send_signed_env_bond_post(
            &self.http,
            &self.endpoint_url,
            req,
            self.worker_vault.as_ref(),
        )
        .await
    }

    async fn ensure_leased(&self) -> Result<(String, u64), String> {
        {
            let st = self.lease_state.lock().unwrap_or_else(|e| e.into_inner());
            if st.machine.state.instance_state == remote_ebl::InstanceState::Tombstoned {
                return Err("remote environment instance already tombstoned".to_string());
            }
            if st.machine.state.instance_state == remote_ebl::InstanceState::Active
                && let Some(ref id) = st.instance_id
                && st.runtime_epoch >= 1
            {
                return Ok((id.clone(), st.runtime_epoch));
            }
        }

        // Single-flight initial PrepareLayers/Provision + ClaimLease driven by ILVM Tokio adapter!
        let _gate = self.provision_gate.lock().await;
        let (mut machine, cur_id, cur_epoch) = {
            let st = self.lease_state.lock().unwrap_or_else(|e| e.into_inner());
            if st.machine.state.instance_state == remote_ebl::InstanceState::Tombstoned {
                return Err("remote environment instance already tombstoned".to_string());
            }
            if st.machine.state.instance_state == remote_ebl::InstanceState::Active
                && let Some(ref id) = st.instance_id
                && st.runtime_epoch >= 1
            {
                return Ok((id.clone(), st.runtime_epoch));
            }
            (st.machine.clone(), st.instance_id.clone(), st.runtime_epoch)
        };

        let port = RemoteLeaseAsyncPort {
            session: self,
            instance_id: Mutex::new(cur_id),
            runtime_epoch: std::sync::atomic::AtomicU64::new(cur_epoch),
            last_error: Mutex::new(None),
        };

        let use_layered = self
            .layer_plan
            .as_ref()
            .is_some_and(|p| !p.skip_layer_cache && !p.layers.is_empty());

        if machine.state.instance_state == remote_ebl::InstanceState::Absent {
            if use_layered {
                let prep = remote_ebl_tokio::drive_tokio(
                    &mut machine,
                    remote_ebl::Input::StartPrepareLayers,
                    &port,
                    8,
                    remote_ebl::OnViolation::FailFast,
                )
                .await
                .map_err(|e| format!("ILVM remote prepare_layers error: {e}"))?;
                if let Some(Err(code)) = prep.finished {
                    let mut st = self.lease_state.lock().unwrap_or_else(|e| e.into_inner());
                    st.machine = machine;
                    return Err(port
                        .last_error
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                        .unwrap_or_else(|| format!("remote prepare_layers failed: {code}")));
                }
                let prov = remote_ebl_tokio::drive_tokio(
                    &mut machine,
                    remote_ebl::Input::StartBeginProvisionLayered,
                    &port,
                    8,
                    remote_ebl::OnViolation::FailFast,
                )
                .await
                .map_err(|e| format!("ILVM remote provision error: {e}"))?;
                if let Some(Err(code)) = prov.finished {
                    let mut st = self.lease_state.lock().unwrap_or_else(|e| e.into_inner());
                    st.machine = machine;
                    return Err(port
                        .last_error
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                        .unwrap_or_else(|| format!("remote provision failed: {code}")));
                }
            } else {
                let prov = remote_ebl_tokio::drive_tokio(
                    &mut machine,
                    remote_ebl::Input::StartBeginProvisionDirect,
                    &port,
                    8,
                    remote_ebl::OnViolation::FailFast,
                )
                .await
                .map_err(|e| format!("ILVM remote direct provision error: {e}"))?;
                if let Some(Err(code)) = prov.finished {
                    let mut st = self.lease_state.lock().unwrap_or_else(|e| e.into_inner());
                    st.machine = machine;
                    return Err(port
                        .last_error
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                        .unwrap_or_else(|| format!("remote provision failed: {code}")));
                }
            }
        }

        let claimed = remote_ebl_tokio::drive_tokio(
            &mut machine,
            remote_ebl::Input::StartClaimLease,
            &port,
            8,
            remote_ebl::OnViolation::FailFast,
        )
        .await
        .map_err(|e| format!("ILVM remote claim_lease error: {e}"))?;
        let final_id = port.instance_id.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let final_epoch = port.runtime_epoch.load(std::sync::atomic::Ordering::SeqCst);
        {
            let mut st = self.lease_state.lock().unwrap_or_else(|e| e.into_inner());
            st.machine = machine;
            st.instance_id = final_id.clone();
            st.runtime_epoch = final_epoch;
        }
        if let Some(Err(code)) = claimed.finished {
            return Err(port
                .last_error
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .unwrap_or_else(|| format!("remote claim_lease failed: {code}")));
        }
        let instance_id = final_id.ok_or_else(|| "remote provision returned no instance_id".to_string())?;
        Ok((instance_id, final_epoch))
    }
}

#[async_trait]
impl EnvironmentSession for RemoteEnvironmentSession {
    fn root_display(&self) -> String {
        let st = self.lease_state.lock().unwrap_or_else(|e| e.into_inner());
        match &st.instance_id {
            Some(id) => format!("{}#{id}", self.endpoint_url),
            None => self.endpoint_url.clone(),
        }
    }

    fn lease_epoch(&self) -> u64 {
        self.lease_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .runtime_epoch
    }

    fn lease_state_label(&self) -> String {
        let st = self.lease_state.lock().unwrap_or_else(|e| e.into_inner());
        format!("{:?}", st.machine.state.instance_state)
    }

    async fn step_async(&self, action: &Action, default_timeout: Duration) -> Observation {
        let (instance_id, lease_epoch) = match self.ensure_leased().await {
            Ok(v) => v,
            Err(reason) => {
                return Observation::Ambiguous {
                    action_id: action.id.clone(),
                    reason,
                };
            }
        };

        if action.kind == "read_file" {
            let path = action
                .params
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let start_line = action
                .params
                .get("start_line")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            let end_line = action
                .params
                .get("end_line")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            let req = EnvironmentBondRequest::ReadFile {
                instance_id,
                lease_epoch,
                path: path.clone(),
            };
            return match self.post_op(&req).await {
                Ok(EnvironmentBondResponse::Ok { mut payload, .. }) => {
                    if let Some(raw_text) = payload
                        .get("content")
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                    {
                        let slice = openma_core::tools::slice_file_lines(
                            &raw_text,
                            &path,
                            start_line,
                            end_line,
                            &openma_core::tools::ToolOutputSpillPolicy::default(),
                        );
                        payload["content"] = serde_json::Value::String(slice.content);
                        payload["total_lines"] = serde_json::json!(slice.total_lines);
                        payload["total_bytes"] = serde_json::json!(slice.total_bytes);
                        payload["start_line"] = serde_json::json!(slice.start_line);
                        payload["end_line"] = serde_json::json!(slice.end_line);
                        payload["truncated"] = serde_json::json!(slice.truncated);
                        if let Some(h) = slice.hint {
                            payload["hint"] = serde_json::Value::String(h);
                        }
                    }
                    Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload,
                        cost_picodollars: 0,
                    }
                }
                Ok(EnvironmentBondResponse::Rejected { code, message }) => {
                    Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "error": message, "code": code }),
                        cost_picodollars: 0,
                    }
                }
                Ok(EnvironmentBondResponse::Ambiguous { reason }) | Err(reason) => {
                    Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason,
                    }
                }
            };
        }

        if action.kind == "edit_file" {
            let path = action
                .params
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let old_string = action
                .params
                .get("old_string")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let new_string = action
                .params
                .get("new_string")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let replace_all = action
                .params
                .get("replace_all")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let read_req = EnvironmentBondRequest::ReadFile {
                instance_id: instance_id.clone(),
                lease_epoch,
                path: path.clone(),
            };
            let current = match self.post_op(&read_req).await {
                Ok(EnvironmentBondResponse::Ok { payload, .. }) => payload
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                Ok(EnvironmentBondResponse::Rejected { code, message }) => {
                    return Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "ok": false, "error": message, "code": code }),
                        cost_picodollars: 0,
                    };
                }
                Ok(EnvironmentBondResponse::Ambiguous { reason }) | Err(reason) => {
                    return Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason,
                    };
                }
            };
            let outcome = match openma_core::tools::apply_exact_edit(
                &current,
                old_string,
                new_string,
                replace_all,
            ) {
                Ok(o) => o,
                Err(err) => {
                    return Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({
                            "ok": false,
                            "path": path,
                            "error": err.to_string(),
                            "detail": err,
                        }),
                        cost_picodollars: 0,
                    };
                }
            };
            let write_req = EnvironmentBondRequest::WriteFile {
                instance_id,
                lease_epoch,
                path: path.clone(),
                content_base64: encode_base64(outcome.updated_content.as_bytes()),
            };
            return match self.post_op(&write_req).await {
                Ok(EnvironmentBondResponse::Ok { .. }) => Observation::Deterministic {
                    action_id: action.id.clone(),
                    payload: serde_json::json!({
                        "ok": true,
                        "path": path,
                        "replacements": outcome.replacements,
                        "match_lines": outcome.match_lines,
                        "bytes_written": outcome.bytes_after,
                    }),
                    cost_picodollars: 0,
                },
                Ok(EnvironmentBondResponse::Rejected { code, message }) => {
                    Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "ok": false, "error": message, "code": code }),
                        cost_picodollars: 0,
                    }
                }
                Ok(EnvironmentBondResponse::Ambiguous { reason }) | Err(reason) => {
                    Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason,
                    }
                }
            };
        }

        if action.kind == "apply_patch" {
            let patch_text = action
                .params
                .get("patch")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let ops = match openma_core::tools::parse_patch(patch_text) {
                Ok(o) => o,
                Err(e) => {
                    return Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "ok": false, "error": e }),
                        cost_picodollars: 0,
                    };
                }
            };
            let mut existing = std::collections::BTreeMap::new();
            for op in &ops {
                if let openma_core::tools::PatchFileOp::UpdateFile { path, .. }
                | openma_core::tools::PatchFileOp::DeleteFile { path } = op
                    && !existing.contains_key(path)
                {
                    let req = EnvironmentBondRequest::ReadFile {
                        instance_id: instance_id.clone(),
                        lease_epoch,
                        path: path.clone(),
                    };
                    if let Ok(EnvironmentBondResponse::Ok { payload, .. }) =
                        self.post_op(&req).await
                        && let Some(c) = payload.get("content").and_then(|v| v.as_str())
                    {
                        existing.insert(path.clone(), c.to_string());
                    }
                }
            }
            let plan = match openma_core::tools::apply_patch_to_files(patch_text, &existing) {
                Ok(p) => p,
                Err(e) => {
                    return Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "ok": false, "error": e }),
                        cost_picodollars: 0,
                    };
                }
            };
            let mut written = Vec::new();
            for (path, content) in &plan.writes {
                let req = EnvironmentBondRequest::WriteFile {
                    instance_id: instance_id.clone(),
                    lease_epoch,
                    path: path.clone(),
                    content_base64: encode_base64(content.as_bytes()),
                };
                if let Err(reason) = self.post_op(&req).await {
                    return Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason,
                    };
                }
                written.push(path.clone());
            }
            for del_path in &plan.deletes {
                let quoted = shell_single_quote(del_path);
                let req = EnvironmentBondRequest::ExecCommand {
                    instance_id: instance_id.clone(),
                    lease_epoch,
                    command: format!("rm -f -- {quoted}"),
                    timeout_ms: 10_000,
                };
                let _ = self.post_op(&req).await;
            }
            return Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({
                    "ok": true,
                    "files_written": written,
                    "files_deleted": plan.deletes,
                    "summary": plan.summary,
                }),
                cost_picodollars: 0,
            };
        }

        let req = match action.kind.as_str() {
            "list_dir" => {
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or(".");
                let q = shell_single_quote(rel);
                EnvironmentBondRequest::ExecCommand {
                    instance_id,
                    lease_epoch,
                    command: if rel == "." {
                        "ls".to_string()
                    } else {
                        format!("ls -- {q}")
                    },
                    timeout_ms: default_timeout.as_millis() as u64,
                }
            }
            "grep_search" => {
                let pattern = action
                    .params
                    .get("pattern")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or(".");
                let ci = action
                    .params
                    .get("case_insensitive")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let max_res = action
                    .params
                    .get("max_results")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(100)
                    .clamp(1, 2000);
                let q_pat = shell_single_quote(pattern);
                let q_rel = shell_single_quote(rel);
                let ci_flag = if ci { "-i " } else { "" };
                let cmd = format!(
                    "if command -v rg >/dev/null 2>&1; then rg --no-heading --line-number --color=never --glob '!.git/**' --glob '!node_modules/**' --glob '!target/**' {ci_flag}-e {q_pat} -- {q_rel}; else grep -rnE --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=target {ci_flag}-e {q_pat} -- {q_rel}; fi | head -n {max_res}"
                );
                EnvironmentBondRequest::ExecCommand {
                    instance_id,
                    lease_epoch,
                    command: cmd,
                    timeout_ms: default_timeout.as_millis() as u64,
                }
            }
            "glob_files" => {
                let pattern = action
                    .params
                    .get("pattern")
                    .and_then(|v| v.as_str())
                    .unwrap_or("*");
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or(".");
                let max_res = action
                    .params
                    .get("max_results")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(200)
                    .clamp(1, 2000);
                let q_pat = shell_single_quote(pattern);
                let q_rel = shell_single_quote(rel);
                let cmd = format!(
                    "if command -v python3 >/dev/null 2>&1; then python3 -c 'import fnmatch,os,sys; base,pat,lim=sys.argv[1],sys.argv[2],int(sys.argv[3]); skip={{\".git\",\".openma\",\"node_modules\",\"target\",\"__pycache__\"}}; out=[]\nfor r,ds,fs in os.walk(base):\n ds[:]=[d for d in sorted(ds) if d not in skip]\n for f in sorted(fs):\n  p=os.path.relpath(os.path.join(r,f), base).replace(os.sep, \"/\")\n  if fnmatch.fnmatch(p, pat) or (\"/\" not in pat and fnmatch.fnmatch(f, pat)) or (pat.startswith(\"**/\") and fnmatch.fnmatch(p, pat[3:])):\n   out.append(p)\nprint(\"\\n\".join(out[:lim]))' {q_rel} {q_pat} {max_res}; else find {q_rel} \\( -name .git -o -name node_modules -o -name target \\) -prune -o -type f -print | sort | head -n {max_res}; fi"
                );
                EnvironmentBondRequest::ExecCommand {
                    instance_id,
                    lease_epoch,
                    command: cmd,
                    timeout_ms: default_timeout.as_millis() as u64,
                }
            }
            "write_file" => {
                let content = action
                    .params
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                EnvironmentBondRequest::WriteFile {
                    instance_id,
                    lease_epoch,
                    path: action
                        .params
                        .get("path")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    content_base64: encode_base64(content.as_bytes()),
                }
            }
            "bash" => {
                let timeout_ms = action
                    .params
                    .get("timeout_ms")
                    .and_then(|v| v.as_u64())
                    .map(|ms| ms.max(1).min(default_timeout.as_millis() as u64))
                    .unwrap_or(default_timeout.as_millis() as u64);
                let raw_cmd = action
                    .params
                    .get("command")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let command = match action.params.get("cwd").and_then(|v| v.as_str()) {
                    Some(cwd) if !cwd.trim().is_empty() => {
                        let q_cwd = shell_single_quote(cwd);
                        format!("cd -- {q_cwd} && {raw_cmd}")
                    }
                    _ => raw_cmd.to_string(),
                };
                EnvironmentBondRequest::ExecCommand {
                    instance_id,
                    lease_epoch,
                    command,
                    timeout_ms,
                }
            }
            other => {
                return Observation::Deterministic {
                    action_id: action.id.clone(),
                    payload: serde_json::json!({ "error": format!("unknown remote tool `{other}`") }),
                    cost_picodollars: 0,
                };
            }
        };

        match self.post_op(&req).await {
            Ok(EnvironmentBondResponse::Ok { payload, .. }) => Observation::Deterministic {
                action_id: action.id.clone(),
                payload,
                cost_picodollars: 0,
            },
            Ok(EnvironmentBondResponse::Rejected { code, message }) => Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({ "error": message, "code": code }),
                cost_picodollars: 0,
            },
            Ok(EnvironmentBondResponse::Ambiguous { reason }) => Observation::Ambiguous {
                action_id: action.id.clone(),
                reason,
            },
            Err(reason) => Observation::Ambiguous {
                action_id: action.id.clone(),
                reason,
            },
        }
    }

    fn release_and_tombstone(&self) -> Result<(), String> {
        let taken = {
            let mut st = self.lease_state.lock().unwrap_or_else(|e| e.into_inner());
            if st.machine.state.instance_state == remote_ebl::InstanceState::Active {
                let _ = st.machine.observe(
                    remote_ebl::Input::StartDriftOrExpireLease,
                    remote_ebl::OnViolation::FailFast,
                    |_| {},
                    |_| {},
                );
            }
            if st.machine.state.instance_state != remote_ebl::InstanceState::Tombstoned
                && (st.machine.state.provisioned_rank == 1
                    || st.machine.state.instance_state == remote_ebl::InstanceState::PreparingLayers
                    || st.machine.state.instance_state == remote_ebl::InstanceState::LayersReady)
            {
                struct TombstonePort;
                impl remote_ebl::EnvironmentBondLeasePort<RemoteLeaseOpaques> for TombstonePort {
                    fn execute(
                        &mut self,
                        _effect: remote_ebl::Effect<RemoteLeaseOpaques>,
                        _state: &mut remote_ebl::EnvironmentBondLease<RemoteLeaseOpaques>,
                    ) -> remote_ebl::EffectOutcome<RemoteLeaseOpaques> {
                        remote_ebl::EffectOutcome::DestroyInstanceOk(true)
                    }
                }
                let mut port = TombstonePort;
                let _ = remote_ebl::drive_with_port(
                    &mut st.machine,
                    remote_ebl::Input::StartTombstone,
                    &mut port,
                    4,
                );
            }
            st.instance_id.take()
        };
        if let Some(instance_id) = taken {
            let http = self.http.clone();
            let url = self.endpoint_url.clone();
            let worker_vault = self.worker_vault.clone();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let req = EnvironmentBondRequest::Tombstone { instance_id };
                    let _ = send_signed_env_bond_post(&http, &url, &req, worker_vault.as_ref()).await;
                });
            }
        }
        Ok(())
    }
}

/// Factory wiring a remote HTTP Environment Bond (e.g., `bonds/env-bond-ts` for E2B / Daytona /
/// Mabox / Docker or Rust `--role=env-bond`) into `EpisodeController` and
/// `POST /v1/environment_builds/:id/materialize`, with optional Vault-backed HMAC-SHA256
/// channel authentication (`INV-S34`, `INV-SEC7`).
#[derive(Clone)]
pub struct RemoteEnvironmentBondFactory {
    endpoint_url: String,
    health_url: String,
    template_id: String,
    workspace_id: String,
    layer_plan: Option<openma_core::env_layers::EnvLayerStackPlan>,
    sandbox_native_available: Arc<AtomicBool>,
    buildkit_available: Arc<AtomicBool>,
    egress_caps: Arc<Mutex<SandboxEgressCapabilities>>,
    worker_vault: Option<(Arc<VaultService>, WorkerChannelVaultRef)>,
}

impl std::fmt::Debug for RemoteEnvironmentBondFactory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteEnvironmentBondFactory")
            .field("endpoint_url", &self.endpoint_url)
            .field("template_id", &self.template_id)
            .field("workspace_id", &self.workspace_id)
            .field(
                "sandbox_native_available",
                &self.sandbox_native_available.load(Ordering::Relaxed),
            )
            .field(
                "buildkit_available",
                &self.buildkit_available.load(Ordering::Relaxed),
            )
            .field("vault_channel_bound", &self.worker_vault.is_some())
            .finish()
    }
}

impl RemoteEnvironmentBondFactory {
    pub fn new(base_url: impl Into<String>) -> Self {
        let raw = base_url.into();
        let trimmed = raw.trim_end_matches('/');
        let (endpoint_url, health_url) = if let Some(prefix) = trimmed.strip_suffix("/v1/env-bond") {
            (trimmed.to_string(), format!("{prefix}/healthz"))
        } else {
            (format!("{trimmed}/v1/env-bond"), format!("{trimmed}/healthz"))
        };
        Self {
            endpoint_url,
            health_url,
            template_id: "default".to_string(),
            workspace_id: "default".to_string(),
            layer_plan: None,
            sandbox_native_available: Arc::new(AtomicBool::new(false)),
            buildkit_available: Arc::new(AtomicBool::new(true)),
            egress_caps: Arc::new(Mutex::new(SandboxEgressCapabilities::default())),
            worker_vault: None,
        }
    }

    /// Attaches a Vault-sealed `worker_hmac` credential (`INV-S34`, `INV-SEC7`) so every
    /// Control Plane -> Worker RPC is signed just-in-time with zero plaintext keys in config.
    pub fn with_vault_channel(
        mut self,
        vault: Arc<VaultService>,
        vault_ref: WorkerChannelVaultRef,
    ) -> Self {
        self.worker_vault = Some((vault, vault_ref));
        self
    }

    /// Explicitly configures the remote worker's `SandboxEgressCapabilities` (overridden when
    /// `probe_capabilities()` fetches live `egress_capabilities` from `/healthz`).
    pub fn with_egress_capabilities(self, caps: SandboxEgressCapabilities) -> Self {
        *self.egress_caps.lock().unwrap_or_else(|e| e.into_inner()) = caps;
        self
    }

    pub fn with_capabilities(self, sandbox_native: bool, buildkit: bool) -> Self {
        self.sandbox_native_available
            .store(sandbox_native, Ordering::Relaxed);
        self.buildkit_available.store(buildkit, Ordering::Relaxed);
        self
    }

    pub fn with_layer_plan(
        mut self,
        plan: openma_core::env_layers::EnvLayerStackPlan,
    ) -> Self {
        self.layer_plan = Some(plan);
        self
    }

    /// Probes the remote Environment Bond's `GET /healthz` endpoint to discover its live
    /// `(sandbox_native_bake, buildkit)` AND `egress_capabilities` (`enforced`/`ip_whitelist`/etc.).
    pub async fn probe_capabilities(&self) -> Result<(bool, bool), String> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| format!("probe client build error: {e}"))?;
        let resp = client
            .get(&self.health_url)
            .send()
            .await
            .map_err(|e| format!("probe {} failed: {e}", self.health_url))?;
        let body: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("probe {} JSON decode failed: {e}", self.health_url))?;
        let native = body
            .get("capabilities")
            .and_then(|c| c.get("sandbox_native_bake"))
            .and_then(|v| v.as_bool())
            .or_else(|| body.get("sandbox_native_available").and_then(|v| v.as_bool()))
            .unwrap_or(false);
        let bk = body
            .get("capabilities")
            .and_then(|c| c.get("buildkit"))
            .and_then(|v| v.as_bool())
            .or_else(|| body.get("buildkit_available").and_then(|v| v.as_bool()))
            .unwrap_or(false);
        if let Some(ec_val) = body.get("egress_capabilities")
            && let Ok(parsed_caps) =
                serde_json::from_value::<SandboxEgressCapabilities>(ec_val.clone())
        {
            *self.egress_caps.lock().unwrap_or_else(|e| e.into_inner()) = parsed_caps;
        }
        self.sandbox_native_available.store(native, Ordering::Relaxed);
        self.buildkit_available.store(bk, Ordering::Relaxed);
        Ok((native, bk))
    }
}

#[async_trait]
impl EnvironmentBondFactory for RemoteEnvironmentBondFactory {
    fn provision_and_claim(
        &self,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Arc<dyn EnvironmentSession>, String> {
        Ok(Arc::new(RemoteEnvironmentSession {
            http: reqwest::Client::builder().no_proxy().build().unwrap_or_default(),
            endpoint_url: self.endpoint_url.clone(),
            template_id: self.template_id.clone(),
            workspace_id: self.workspace_id.clone(),
            session_id: session_id.to_string(),
            owner_id: format!("host_{session_id}_{thread_id}"),
            layer_plan: self.layer_plan.clone(),
            network_policy: None,
            compiled_firewall: None,
            egress_env: BTreeMap::new(),
            worker_vault: self.worker_vault.clone(),
            lease_state: Mutex::new(RemoteLeaseState::default()),
            provision_gate: tokio::sync::Mutex::new(()),
        }))
    }

    fn sandbox_native_available(&self) -> bool {
        self.sandbox_native_available.load(Ordering::Relaxed)
    }

    fn buildkit_available(&self) -> bool {
        self.buildkit_available.load(Ordering::Relaxed)
    }

    fn egress_capabilities(&self) -> SandboxEgressCapabilities {
        self.egress_caps
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    async fn provision_and_claim_with_plan(
        &self,
        session_id: &str,
        thread_id: &str,
        plan: Option<&openma_core::env_layers::EnvLayerStackPlan>,
    ) -> Result<ProvisionedEnvironmentSession, String> {
        self.provision_and_claim_with_egress(session_id, thread_id, plan, None)
            .await
    }

    async fn provision_and_claim_with_egress(
        &self,
        session_id: &str,
        thread_id: &str,
        plan: Option<&openma_core::env_layers::EnvLayerStackPlan>,
        egress: Option<SandboxEgressAttachment>,
    ) -> Result<ProvisionedEnvironmentSession, String> {
        let effective_plan = plan.cloned().or_else(|| self.layer_plan.clone());
        let backend = effective_plan
            .as_ref()
            .map(|p| p.effective_backend)
            .unwrap_or(openma_core::env_layers::EnvPrepBackend::DirectLive);
        let artifact_ref = effective_plan
            .as_ref()
            .map(|p| format!("remote://layer/{}", p.top_layer_key));
        let (network_policy, compiled_firewall, egress_env) = match egress {
            Some(att) => (att.network_policy, att.compiled_firewall, att.egress_env),
            None => (None, None, BTreeMap::new()),
        };
        let session: Arc<dyn EnvironmentSession> = Arc::new(RemoteEnvironmentSession {
            http: reqwest::Client::builder().no_proxy().build().unwrap_or_default(),
            endpoint_url: self.endpoint_url.clone(),
            template_id: self.template_id.clone(),
            workspace_id: self.workspace_id.clone(),
            session_id: session_id.to_string(),
            owner_id: format!("host_{session_id}_{thread_id}"),
            layer_plan: effective_plan,
            network_policy,
            compiled_firewall,
            egress_env,
            worker_vault: self.worker_vault.clone(),
            lease_state: Mutex::new(RemoteLeaseState::default()),
            provision_gate: tokio::sync::Mutex::new(()),
        });
        Ok(ProvisionedEnvironmentSession {
            session,
            backend,
            artifact_ref,
            layers_built: 0,
            layers_hit: 0,
            single_flight_joins: 0,
        })
    }

    async fn materialize_layer_plan(
        &self,
        plan: &openma_core::env_layers::EnvLayerStackPlan,
    ) -> Result<MaterializedLayerSummary, String> {
        if plan.skip_layer_cache {
            return Ok(MaterializedLayerSummary {
                backend: openma_core::env_layers::EnvPrepBackend::DirectLive,
                artifact_ref: format!("direct://{}", plan.top_layer_key),
                layers_built: 0,
                layers_hit: 0,
                single_flight_joins: 0,
            });
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| format!("remote materialize client error: {e}"))?;
        let req = EnvironmentBondRequest::ResolveLayerStack {
            workspace_id: self.workspace_id.clone(),
            strategy: plan.strategy,
            sandbox_native_available: Some(self.sandbox_native_available()),
            buildkit_available: Some(self.buildkit_available()),
            plan: plan.clone(),
        };
        let parsed = send_signed_env_bond_post(
            &client,
            &self.endpoint_url,
            &req,
            self.worker_vault.as_ref(),
        )
        .await?;
        match parsed {
            EnvironmentBondResponse::Ok { payload, .. } => {
                let backend = match payload
                    .get("backend_used")
                    .or_else(|| payload.get("backend"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                {
                    "sandbox_native" => openma_core::env_layers::EnvPrepBackend::SandboxNative,
                    "build_kit" | "buildkit" => openma_core::env_layers::EnvPrepBackend::BuildKit,
                    "direct_live" => openma_core::env_layers::EnvPrepBackend::DirectLive,
                    _ => openma_core::env_layers::EnvPrepBackend::Snapshot,
                };
                let artifact_ref = payload
                    .get("artifact_ref")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&plan.top_layer_key)
                    .to_string();
                let layers_built = payload
                    .get("layers_built")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
                let layers_hit = payload
                    .get("layers_hit")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
                let single_flight_joins = payload
                    .get("single_flight_joins")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
                Ok(MaterializedLayerSummary {
                    backend,
                    artifact_ref,
                    layers_built,
                    layers_hit,
                    single_flight_joins,
                })
            }
            EnvironmentBondResponse::Rejected { code, message } => {
                Err(format!("remote materialize rejected ({code}): {message}"))
            }
            EnvironmentBondResponse::Ambiguous { reason } => {
                Err(format!("remote materialize ambiguous: {reason}"))
            }
        }
    }
}

#[cfg(feature = "bond-code-mode")]
mod code_mode_adapter {
    use super::*;

/// Composition-root adapter bridging `bonds/code-mode` (`DurableCodeExecutor`) to `CodeModeBondPort`.
pub struct CodeModeBondPortAdapter {
    storage: Arc<dyn StoragePort>,
    executor: DurableCodeExecutor,
}

impl CodeModeBondPortAdapter {
    pub fn new(storage: Arc<dyn StoragePort>) -> Self {
        Self {
            storage,
            executor: DurableCodeExecutor::new(),
        }
    }
}

#[async_trait]
impl CodeModeBondPort for CodeModeBondPortAdapter {
    async fn run_script_step(
        &self,
        key: &ThreadKey,
        run_id: &str,
        script_source: &str,
        owner_id: &str,
        expected_epoch: u64,
        now_ms: i64,
    ) -> Result<serde_json::Value, String> {
        let script = parse_code_mode_script(script_source).map_err(|e| e.to_string())?;
        let outcome = self
            .executor
            .run_step(
                self.storage.as_ref(),
                key,
                run_id,
                &script,
                owner_id,
                expected_epoch,
                now_ms,
                30_000,
            )
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_value(outcome).map_err(|e| e.to_string())
    }
}
}
#[cfg(feature = "bond-code-mode")]
pub use code_mode_adapter::CodeModeBondPortAdapter;

#[cfg(feature = "bond-matter")]
mod matter_adapter {
    use super::*;

/// Default local stdout/no-op Matter platform client for single-binary trial deployments.
#[derive(Debug, Default)]
pub struct LocalLogMatterClient;

#[async_trait]
impl MatterPlatformClient for LocalLogMatterClient {
    async fn post_reply(
        &self,
        platform: &str,
        external_thread_id: &str,
        _text: &str,
    ) -> Result<String, String> {
        Ok(format!("local_matter_{platform}_{external_thread_id}"))
    }

    async fn add_reaction(
        &self,
        platform: &str,
        external_thread_id: &str,
        message_id: &str,
        emoji: &str,
    ) -> Result<String, String> {
        Ok(format!(
            "local_react_{platform}_{external_thread_id}_{message_id}_{emoji}"
        ))
    }
}

fn map_matter_deploy_err(err: MatterDeploymentError) -> MatterPortError {
    match err {
        MatterDeploymentError::InvalidRequest(m) => MatterPortError::InvalidRequest(m),
        MatterDeploymentError::NotFound(m) => MatterPortError::NotFound(m),
        MatterDeploymentError::Conflict(m) => MatterPortError::Conflict(m),
        other => MatterPortError::Backend(other.to_string()),
    }
}

/// Composition-root adapter bridging `bonds/matter` (`MatterChannelBridge` +
/// `MatterDeploymentService`) to `MatterBondPort`.
pub struct MatterBondPortAdapter {
    bridge: MatterChannelBridge<dyn StoragePort, dyn MatterChannelStore, dyn MatterPlatformClient>,
    deployments: MatterDeploymentService<dyn StoragePort, dyn MatterStore>,
}

impl MatterBondPortAdapter {
    pub fn new(
        storage: Arc<dyn StoragePort>,
        matter_store: Arc<dyn MatterStore>,
        client: Arc<dyn MatterPlatformClient>,
    ) -> Self {
        let channel_store: Arc<dyn MatterChannelStore> = matter_store.clone();
        Self {
            bridge: MatterChannelBridge::new(storage.clone(), channel_store, client),
            deployments: MatterDeploymentService::new(storage, matter_store),
        }
    }
}

#[async_trait]
impl MatterBondPort for MatterBondPortAdapter {
    async fn ingest_inbound(
        &self,
        workspace_id: &str,
        payload: serde_json::Value,
        now_ms: i64,
    ) -> Result<serde_json::Value, String> {
        let msg = InboundMatterMessage {
            workspace_id: workspace_id.to_string(),
            platform: payload["platform"]
                .as_str()
                .ok_or_else(|| "missing field `platform`".to_string())?
                .to_string(),
            external_thread_id: payload["external_thread_id"]
                .as_str()
                .ok_or_else(|| "missing field `external_thread_id`".to_string())?
                .to_string(),
            external_msg_id: payload["external_msg_id"]
                .as_str()
                .ok_or_else(|| "missing field `external_msg_id`".to_string())?
                .to_string(),
            sender_id: payload["sender_id"]
                .as_str()
                .unwrap_or("external_user")
                .to_string(),
            text: payload["text"].as_str().unwrap_or("").to_string(),
            default_agent_id: payload["agent_id"]
                .as_str()
                .unwrap_or("agt_default")
                .to_string(),
            received_at_ms: now_ms,
        };
        let outcome = self
            .bridge
            .ingest_inbound_message(&msg)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_value(outcome).map_err(|e| e.to_string())
    }

    async fn dispatch_outbound(
        &self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<serde_json::Value, String> {
        let delivered = self
            .bridge
            .dispatch_outbound_custom_tools(key, now_ms)
            .await
            .map_err(|e| e.to_string())?;
        serde_json::to_value(delivered).map_err(|e| e.to_string())
    }

    async fn create_deployment(
        &self,
        workspace_id: &str,
        payload: serde_json::Value,
        now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        let input: CreateMatterDeploymentInput = serde_json::from_value(payload)
            .map_err(|e| MatterPortError::InvalidRequest(e.to_string()))?;
        let rec = self
            .deployments
            .create_deployment(workspace_id, input, now_ms)
            .await
            .map_err(map_matter_deploy_err)?;
        Ok(deployment_to_wire_json(&rec))
    }

    async fn list_deployments(
        &self,
        workspace_id: &str,
        query: serde_json::Value,
    ) -> Result<serde_json::Value, MatterPortError> {
        let filter: ListDeploymentsFilter = serde_json::from_value(query).unwrap_or_default();
        let (items, next_page) = self
            .deployments
            .list_deployments(workspace_id, filter)
            .await
            .map_err(map_matter_deploy_err)?;
        let data: Vec<serde_json::Value> = items.iter().map(deployment_to_wire_json).collect();
        Ok(serde_json::json!({ "data": data, "next_page": next_page }))
    }

    async fn get_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
    ) -> Result<serde_json::Value, MatterPortError> {
        let rec = self
            .deployments
            .get_deployment(workspace_id, deployment_id)
            .await
            .map_err(map_matter_deploy_err)?;
        Ok(deployment_to_wire_json(&rec))
    }

    async fn update_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        payload: serde_json::Value,
        now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        let patch: UpdateMatterDeploymentInput = serde_json::from_value(payload)
            .map_err(|e| MatterPortError::InvalidRequest(e.to_string()))?;
        let rec = self
            .deployments
            .update_deployment(workspace_id, deployment_id, patch, now_ms)
            .await
            .map_err(map_matter_deploy_err)?;
        Ok(deployment_to_wire_json(&rec))
    }

    async fn pause_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        let rec = self
            .deployments
            .pause_deployment(workspace_id, deployment_id, now_ms)
            .await
            .map_err(map_matter_deploy_err)?;
        Ok(deployment_to_wire_json(&rec))
    }

    async fn unpause_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        let rec = self
            .deployments
            .unpause_deployment(workspace_id, deployment_id, now_ms)
            .await
            .map_err(map_matter_deploy_err)?;
        Ok(deployment_to_wire_json(&rec))
    }

    async fn archive_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        let rec = self
            .deployments
            .archive_deployment(workspace_id, deployment_id, now_ms)
            .await
            .map_err(map_matter_deploy_err)?;
        Ok(deployment_to_wire_json(&rec))
    }

    async fn run_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
        now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        let run = self
            .deployments
            .trigger_run(
                workspace_id,
                deployment_id,
                MatterDeploymentTriggerContext::Manual,
                now_ms,
            )
            .await
            .map_err(map_matter_deploy_err)?;
        Ok(run_to_wire_json(&run))
    }

    async fn tick_deployments(
        &self,
        workspace_id: &str,
        now_ms: i64,
    ) -> Result<serde_json::Value, MatterPortError> {
        let out = self
            .deployments
            .tick_due_deployments(workspace_id, now_ms)
            .await
            .map_err(map_matter_deploy_err)?;
        serde_json::to_value(out).map_err(|e| MatterPortError::Backend(e.to_string()))
    }

    async fn list_deployment_runs(
        &self,
        workspace_id: &str,
        query: serde_json::Value,
    ) -> Result<serde_json::Value, MatterPortError> {
        let filter: ListDeploymentRunsFilter = serde_json::from_value(query).unwrap_or_default();
        let (items, next_page) = self
            .deployments
            .list_runs(workspace_id, filter)
            .await
            .map_err(map_matter_deploy_err)?;
        let data: Vec<serde_json::Value> = items.iter().map(run_to_wire_json).collect();
        Ok(serde_json::json!({ "data": data, "next_page": next_page }))
    }

    async fn get_deployment_run(
        &self,
        workspace_id: &str,
        run_id: &str,
    ) -> Result<serde_json::Value, MatterPortError> {
        let run = self
            .deployments
            .get_run(workspace_id, run_id)
            .await
            .map_err(map_matter_deploy_err)?;
        Ok(run_to_wire_json(&run))
    }
}
}
#[cfg(feature = "bond-matter")]
pub use matter_adapter::{LocalLogMatterClient, MatterBondPortAdapter};

#[cfg(feature = "bond-server-tool")]
mod server_tool_adapter {
    use super::*;

/// Composition-root adapter bridging `bonds/server-tool` (`ServerToolExecutor`) to `ServerToolBondPort`.
pub struct ServerToolBondPortAdapter {
    executor: ServerToolExecutor,
}

impl ServerToolBondPortAdapter {
    pub fn new(policy: ServerToolPolicy) -> Self {
        Self {
            executor: ServerToolExecutor::new(policy, Arc::new(UnconfiguredSearchBackend)),
        }
    }
}

#[async_trait]
impl ServerToolBondPort for ServerToolBondPortAdapter {
    async fn invoke(&self, req: ServerToolRequest) -> ServerToolResponse {
        self.executor.execute(&req).await
    }
}
}
#[cfg(feature = "bond-server-tool")]
pub use server_tool_adapter::ServerToolBondPortAdapter;

#[cfg(feature = "bond-acp-harness")]
mod acp_harness_adapter {
    use super::*;
    use std::path::PathBuf;
    use openma_bond_acp_harness::{
        AcpHarnessRunnerService, AcpHarnessStreamEvent, AcpHarnessTurnRequest, AcpProcessSpawner,
    };
    use tokio::sync::{mpsc, watch};

    /// Composition-root adapter bridging decoupled `bonds/acp-harness` (`AcpHarnessRunnerService`)
    /// to Ring 3's narrow `AcpHarnessPort` (`AX-6` intact).
    #[derive(Default)]
    pub struct AcpHarnessPortAdapter {
        service: AcpHarnessRunnerService,
    }

    impl AcpHarnessPortAdapter {
        pub fn with_spawner(spawner: Arc<dyn AcpProcessSpawner>) -> Self {
            Self {
                service: AcpHarnessRunnerService::new(spawner),
            }
        }
    }

    #[async_trait]
    impl AcpHarnessPort for AcpHarnessPortAdapter {
        async fn run_turn(
            &self,
            req: AcpHarnessPortRequest,
            cancel_rx: watch::Receiver<bool>,
            stream_tx: Option<mpsc::UnboundedSender<AcpHarnessPortStreamEvent>>,
        ) -> Result<AcpHarnessPortOutput, String> {
            let (inner_tx, forward_handle) = if let Some(outer_tx) = stream_tx {
                let (tx, mut rx) = mpsc::unbounded_channel::<AcpHarnessStreamEvent>();
                let handle = tokio::spawn(async move {
                    while let Some(ev) = rx.recv().await {
                        let mapped = match ev {
                            AcpHarnessStreamEvent::AgentMessageDelta(t) => {
                                AcpHarnessPortStreamEvent::AgentMessageDelta(t)
                            }
                            AcpHarnessStreamEvent::AgentThoughtDelta(t) => {
                                AcpHarnessPortStreamEvent::AgentThoughtDelta(t)
                            }
                            AcpHarnessStreamEvent::ToolCall {
                                call_id,
                                name,
                                kind,
                                raw_input,
                            } => AcpHarnessPortStreamEvent::ToolCall {
                                call_id,
                                name,
                                kind,
                                raw_input,
                            },
                            AcpHarnessStreamEvent::ToolCallUpdate {
                                call_id,
                                status,
                                raw_output,
                                text,
                            } => AcpHarnessPortStreamEvent::ToolCallUpdate {
                                call_id,
                                status,
                                raw_output,
                                text,
                            },
                            AcpHarnessStreamEvent::ShieldDecision {
                                call_id,
                                tool_name,
                                allowed,
                                reason,
                            } => AcpHarnessPortStreamEvent::ShieldDecision {
                                call_id,
                                tool_name,
                                allowed,
                                reason,
                            },
                        };
                        let _ = outer_tx.send(mapped);
                    }
                });
                (Some(tx), Some(handle))
            } else {
                (None, None)
            };

            let workspace_root = PathBuf::from(&req.workspace_root);
            let inner_req = AcpHarnessTurnRequest {
                session_id: req.session_id,
                spec: req.spec,
                shield_level: req.shield_level,
                prompt_text: req.prompt_text,
                recovery_context: req.recovery_context,
                mcp_servers: req.mcp_servers,
                mcp_receipt: req.mcp_receipt,
                runtime_env: req.runtime_env,
                turn_timeout: req.turn_timeout,
            };
            let res = self
                .service
                .run_turn_in_dir(workspace_root, inner_req, cancel_rx, inner_tx)
                .await;
            if let Some(h) = forward_handle {
                let _ = h.await;
            }
            res.map(|out| AcpHarnessPortOutput {
                assistant_text: out.assistant_text,
                thinking_text: out.thinking_text,
                tool_calls: out
                    .tool_calls
                    .into_iter()
                    .map(|tc| AcpHarnessPortToolCall {
                        call_id: tc.call_id,
                        name: tc.name,
                        kind: tc.kind,
                        raw_input: tc.raw_input,
                        status: tc.status,
                        raw_output: tc.raw_output,
                        output_text: tc.output_text,
                    })
                    .collect(),
                shield_denials: out
                    .shield_denials
                    .into_iter()
                    .map(|d| AcpHarnessPortShieldDenial {
                        call_id: d.call_id,
                        tool_name: d.tool_name,
                        reason: d.reason,
                    })
                    .collect(),
                stop_reason: out.stop_reason,
                acp_session_id: out.acp_session_id,
                resumed_native_session: out.resumed_native_session,
                recovery_context_injected: out.recovery_context_injected,
                usage: AcpHarnessPortUsage {
                    input_tokens: out.usage.input_tokens,
                    output_tokens: out.usage.output_tokens,
                    cache_read_input_tokens: out.usage.cache_read_input_tokens,
                    cache_creation_input_tokens: out.usage.cache_creation_input_tokens,
                },
                child_reaped: out.child_reaped,
            })
        }
    }
}
#[cfg(feature = "bond-acp-harness")]
pub use acp_harness_adapter::AcpHarnessPortAdapter;

fn shell_single_quote(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('\'');
    for ch in raw.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}
