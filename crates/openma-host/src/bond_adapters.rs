//! Composition-root adapters bridging concrete Outer Ring Bond crates (`bonds/env-local`,
//! `bonds/mcp`) to Ring 3 runtime ports (`crate::ports`).

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use openma_bond_env_local::LocalEnvironmentBond;
use openma_bond_mcp::{
    McpBondStore, McpDiscoveryState, McpToolDefinition, build_compact_catalog_index,
    search_mcp_tools,
};
use openma_core::pomdp::{Action, Observation};
use openma_storage::ThreadKey;
use tokio::sync::Notify;

use crate::ports::{EnvironmentBondFactory, EnvironmentSession, McpBondPort, McpCatalogSnapshot};

struct LocalEnvSessionAdapter(LocalEnvironmentBond);

#[async_trait]
impl EnvironmentSession for LocalEnvSessionAdapter {
    fn root_display(&self) -> String {
        self.0.root().display().to_string()
    }

    fn lease_epoch(&self) -> u64 {
        self.0.lease_epoch()
    }

    fn lease_state_label(&self) -> String {
        format!("{:?}", self.0.lease_state().instance_state)
    }

    async fn step_async(&mut self, action: &Action, default_timeout: Duration) -> Observation {
        self.0.step_async(action, default_timeout).await
    }

    fn release_and_tombstone(&mut self) -> Result<(), String> {
        self.0.release_and_tombstone()
    }
}

/// Adapts `bonds/env-local` (`LocalEnvironmentBond`) to `EnvironmentBondFactory`.
#[derive(Debug, Clone)]
pub struct LocalEnvironmentBondFactory {
    workdir_root: PathBuf,
}

impl LocalEnvironmentBondFactory {
    pub fn new(workdir_root: PathBuf) -> Self {
        Self { workdir_root }
    }
}

impl EnvironmentBondFactory for LocalEnvironmentBondFactory {
    fn provision_and_claim(
        &self,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Box<dyn EnvironmentSession>, String> {
        let dir = self.workdir_root.join(format!("{session_id}_{thread_id}"));
        let bond = LocalEnvironmentBond::provision_and_claim(dir)?;
        Ok(Box::new(LocalEnvSessionAdapter(bond)))
    }
}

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
            let (name, route, transport) = if let Some(s) = entry.as_str() {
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
            if st.needs_reprobe
                && !st.should_skip_probe(now_ms)
                && st.status != McpDiscoveryState::Pending
                && self
                    .store
                    .enqueue_reprobe(key, "cloud", &st.server_name, now_ms)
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
            if let Some(sha) = st.effective_schema_sha256() {
                snapshot
                    .frozen_hashes
                    .insert(st.server_name.clone(), sha.to_string());
                if let Ok(Some(schema_rec)) = self.store.get_tool_schema(&key.workspace_id, sha).await
                    && let Ok(defs) =
                        serde_json::from_str::<Vec<McpToolDefinition>>(&schema_rec.tools_json)
                {
                    server_tools.push((st.server_name.clone(), defs));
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
            if !catalog.activated_tools.iter().any(|x| x == &fq) {
                catalog.activated_tools.push(fq);
            }
            unlocked.push(serde_json::json!({
                "server_name": srv,
                "tool": def
            }));
        }
        unlocked
    }
}
