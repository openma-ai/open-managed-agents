//! Per-session Environment Bond provisioning, Single-Flight `environment_build` layer stack
//! materialization, Fail-Closed Egress Admission (`INV-SEC7`), IP/CIDR Firewall Compilation,
//! and host-side `HostEgressProxy` RAII binding (`INV-SEC4`).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use openma_core::acp_harness::resolve_environment_acp_install;
use openma_core::egress::{
    CompiledSandboxFirewall, EnvironmentNetworkPolicy, SandboxEgressAdmission,
    UnsupportedLimitedNetworkingMode, check_sandbox_egress_admission, extract_mcp_server_hosts,
    extract_vault_forward_rules,
};
use openma_core::egress_gateway::SandboxTokenScope;
use openma_core::env_layers::{
    EnvLayerPlanRequest, EnvLayerStackPlan, EnvPackagesSpec, EnvPrepStrategy,
    EnvironmentBuildRecord, EnvironmentBuildStatus, SanitizedGithubRepoRef,
    apply_environment_build_transition, extract_github_repo_layers_from_session_config,
    normalize_mount_path, plan_environment_layer_stack, sanitize_repo_url, validate_commit_sha,
};
use openma_core::pomdp::Observation;
use openma_core::protocol::BondRecord;
use openma_storage::ThreadKey;

use super::EpisodeController;
use crate::egress_gateway::{
    EgressGatewayService, MintAttemptFenceRequest, VaultEnvPlaceholderSpec,
};
use crate::egress_proxy::{EgressProxyConfig, HostEgressProxy, resolve_allowlist_public_cidrs};
use crate::ports::{EnvironmentSession, SandboxEgressAttachment};

struct AttemptFenceCleanupGuard {
    gateway: Arc<EgressGatewayService>,
    workspace_id: String,
    session_id: String,
    gateway_env: BTreeMap<String, String>,
}

impl AttemptFenceCleanupGuard {
    fn schedule_purge(&self) {
        let gw = Arc::clone(&self.gateway);
        let ws = self.workspace_id.clone();
        let sid = self.session_id.clone();
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = gw.settle_and_purge_attempt(&ws, &sid, now_ms).await;
            });
        }
    }
}

impl Drop for AttemptFenceCleanupGuard {
    fn drop(&mut self) {
        self.schedule_purge();
    }
}

/// Wraps an `EnvironmentSession` with a per-session host-side `HostEgressProxy` (`INV-SEC4`)
/// and optional Control-Plane Vault-sealed CA Attempt Fence (`INV-S35`/`INV-SEC8`) so both shut
/// down and purge automatically when the sandbox session is released/dropped.
struct EgressBoundEnvironmentSession {
    inner: Arc<dyn EnvironmentSession>,
    _egress_proxy: Arc<HostEgressProxy>,
    fence_guard: Option<AttemptFenceCleanupGuard>,
}

#[async_trait::async_trait]
impl EnvironmentSession for EgressBoundEnvironmentSession {
    fn root_display(&self) -> String {
        self.inner.root_display()
    }
    fn lease_epoch(&self) -> u64 {
        self.inner.lease_epoch()
    }
    fn lease_state_label(&self) -> String {
        self.inner.lease_state_label()
    }
    async fn step_async(
        &self,
        action: &openma_core::pomdp::Action,
        default_timeout: Duration,
    ) -> Observation {
        self.inner.step_async(action, default_timeout).await
    }
    fn release_and_tombstone(&self) -> Result<(), String> {
        if let Some(ref guard) = self.fence_guard {
            guard.schedule_purge();
        }
        self.inner.release_and_tombstone()
    }
    fn runtime_egress_env(&self) -> BTreeMap<String, String> {
        let mut env = self._egress_proxy.sandbox_env_vars();
        if let Some(ref guard) = self.fence_guard {
            env.extend(guard.gateway_env.clone());
        }
        env
    }
    async fn try_execute_speculative_bash_batch(
        &self,
        actions: &[openma_core::pomdp::Action],
        default_timeout: Duration,
    ) -> Option<Vec<Observation>> {
        self.inner
            .try_execute_speculative_bash_batch(actions, default_timeout)
            .await
    }
    async fn step_readonly_staging_async(
        &self,
        action: &openma_core::pomdp::Action,
        default_timeout: Duration,
    ) -> Observation {
        self.inner
            .step_readonly_staging_async(action, default_timeout)
            .await
    }
}

fn resolve_unsupported_limited_mode(
    env_bond_cfg: Option<&serde_json::Value>,
    session_config: &serde_json::Value,
) -> UnsupportedLimitedNetworkingMode {
    let from_json = session_config
        .get("_oma")
        .and_then(|o| o.get("unsupported_limited_networking"))
        .and_then(|v| v.as_str())
        .or_else(|| {
            env_bond_cfg
                .and_then(|c| c.get("_oma"))
                .and_then(|o| o.get("unsupported_limited_networking"))
                .and_then(|v| v.as_str())
        });
    if let Some(raw) = from_json
        && raw.eq_ignore_ascii_case("warn_advisory")
    {
        return UnsupportedLimitedNetworkingMode::WarnAdvisory;
    }
    if let Ok(raw) = std::env::var("OPENMA_UNSUPPORTED_LIMITED_NETWORKING")
        && raw.trim().eq_ignore_ascii_case("warn_advisory")
    {
        return UnsupportedLimitedNetworkingMode::WarnAdvisory;
    }
    UnsupportedLimitedNetworkingMode::FailClosed
}

fn resolve_egress_gateway_base_url(
    env_bond_cfg: Option<&serde_json::Value>,
    session_config: &serde_json::Value,
) -> Option<String> {
    let from_json = session_config
        .get("_oma")
        .and_then(|o| o.get("egress_gateway_base_url"))
        .and_then(|v| v.as_str())
        .or_else(|| {
            env_bond_cfg
                .and_then(|c| c.get("_oma"))
                .and_then(|o| o.get("egress_gateway_base_url"))
                .and_then(|v| v.as_str())
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    from_json.or_else(|| {
        std::env::var("OPENMA_PUBLIC_BASE_URL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    })
}

fn extract_vault_env_placeholder_specs(
    env_bond_cfg: Option<&serde_json::Value>,
    session_config: &serde_json::Value,
) -> Vec<VaultEnvPlaceholderSpec> {
    let mut specs = Vec::new();
    for root in [env_bond_cfg, Some(session_config)].into_iter().flatten() {
        if let Some(arr) = root
            .get("_oma")
            .and_then(|o| o.get("vault_env"))
            .and_then(|v| v.as_array())
        {
            for item in arr {
                if let Ok(spec) = serde_json::from_value::<VaultEnvPlaceholderSpec>(item.clone()) {
                    specs.push(spec);
                }
            }
        }
    }
    specs
}

fn extract_plain_env(
    env_bond_cfg: Option<&serde_json::Value>,
    session_config: &serde_json::Value,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for root in [env_bond_cfg, Some(session_config)].into_iter().flatten() {
        if let Some(obj) = root
            .get("_oma")
            .and_then(|o| o.get("env"))
            .and_then(|v| v.as_object())
        {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    out.insert(k.clone(), s.to_string());
                }
            }
        }
    }
    out
}

struct PreparedSessionEgress {
    proxy: Arc<HostEgressProxy>,
    attachment: SandboxEgressAttachment,
    fence_guard: Option<AttemptFenceCleanupGuard>,
}

impl EpisodeController {
    /// Evaluates fail-closed egress admission (`INV-SEC7`), compiles host + public IP/CIDR
    /// firewall payloads (when supported by the sandbox), starts a per-session host-side
    /// `HostEgressProxy` (`INV-SEC4`), and optionally mints a Vault-sealed CA Attempt Fence
    /// (`INV-S35`/`INV-SEC8`) when a public Control-Plane egress gateway URL is configured.
    async fn prepare_session_egress(
        &self,
        key: &ThreadKey,
        env_bond_cfg: Option<&serde_json::Value>,
        session_config: &serde_json::Value,
        agent_spec: &serde_json::Value,
        always_start_proxy: bool,
    ) -> Result<Option<PreparedSessionEgress>, String> {
        let net_policy = if let Some(cfg) = env_bond_cfg.and_then(|b| b.get("config")) {
            EnvironmentNetworkPolicy::try_from_environment_config(cfg)?
        } else if session_config.get("networking").is_some() {
            EnvironmentNetworkPolicy::try_from_environment_config(session_config)?
        } else {
            EnvironmentNetworkPolicy::Unrestricted
        };

        let mut vault_rules = env_bond_cfg
            .map(extract_vault_forward_rules)
            .unwrap_or_default();
        vault_rules.extend(extract_vault_forward_rules(session_config));

        let placeholder_specs = extract_vault_env_placeholder_specs(env_bond_cfg, session_config);
        let plain_env = extract_plain_env(env_bond_cfg, session_config);
        let gateway_base_url = resolve_egress_gateway_base_url(env_bond_cfg, session_config);

        let mut mcp_hosts = extract_mcp_server_hosts(session_config);
        for h in extract_mcp_server_hosts(agent_spec) {
            if !mcp_hosts.contains(&h) {
                mcp_hosts.push(h);
            }
        }

        let caps = self.env_factory.egress_capabilities();
        let unsupported_mode = resolve_unsupported_limited_mode(env_bond_cfg, session_config);
        match check_sandbox_egress_admission(&net_policy, &caps, unsupported_mode)? {
            SandboxEgressAdmission::Enforced | SandboxEgressAdmission::AllowedUnrestricted => {}
            SandboxEgressAdmission::AdvisoryWithWarning(warn) => {
                eprintln!(
                    "[openma-egress-advisory] session={} thread={}: {warn}",
                    key.session_id, key.thread_id
                );
            }
        }

        let needs_proxy = always_start_proxy
            || !matches!(net_policy, EnvironmentNetworkPolicy::Unrestricted)
            || !vault_rules.is_empty()
            || !placeholder_specs.is_empty();
        if !needs_proxy {
            return Ok(None);
        }

        let resolved_cidrs = if caps.supports_ip_whitelist {
            resolve_allowlist_public_cidrs(&net_policy, &mcp_hosts).await
        } else {
            Vec::new()
        };
        let compiled_firewall =
            CompiledSandboxFirewall::compile(&net_policy, &mcp_hosts, &resolved_cidrs, &caps);

        let mut proxy_cfg = EgressProxyConfig::new(&key.workspace_id, net_policy.clone())
            .with_mcp_hosts(mcp_hosts.clone())
            .with_vault_forward_rules(vault_rules.clone());
        if let Some(ref vault) = self.vault {
            proxy_cfg = proxy_cfg.with_vault(Arc::clone(vault));
        }
        let proxy = Arc::new(HostEgressProxy::start(proxy_cfg).await?);
        let mut egress_env = proxy.sandbox_env_vars();

        // When a Control-Plane public gateway URL and Vault are present, mint a per-attempt
        // Vault-sealed ECDSA P-256 CA + execution-fenced `oma_sbx_` token + `oma_vault_*` env.
        let mut fence_guard = None;
        if let (Some(base_url), Some(vault)) = (gateway_base_url, self.vault.as_ref()) {
            let gw = Arc::new(EgressGatewayService::new(
                Arc::clone(&self.storage),
                Arc::clone(vault),
            ));
            let now = self.now_ms();
            let attempt_id = format!(
                "att_{}_{}",
                now,
                self.ev_seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            );
            let mut req = MintAttemptFenceRequest::new(
                &key.workspace_id,
                &key.session_id,
                &attempt_id,
                SandboxTokenScope::Egress,
                net_policy.clone(),
            );
            req.mcp_hosts = mcp_hosts;
            req.vault_forward_rules = vault_rules;
            req.placeholder_specs = placeholder_specs;
            req.plain_env = plain_env;
            let minted = gw
                .mint_attempt_fence(req, now)
                .await
                .map_err(|e| e.to_string())?;
            let gw_env = minted.sandbox_gateway_env(&base_url);
            egress_env.extend(gw_env.clone());
            fence_guard = Some(AttemptFenceCleanupGuard {
                gateway: gw,
                workspace_id: key.workspace_id.clone(),
                session_id: key.session_id.clone(),
                gateway_env: gw_env,
            });
        }

        let attachment = SandboxEgressAttachment {
            network_policy: Some(net_policy),
            compiled_firewall: Some(compiled_firewall),
            egress_env,
        };
        Ok(Some(PreparedSessionEgress {
            proxy,
            attachment,
            fence_guard,
        }))
    }

    /// Resolves `environment_build_id` / `environment_id` + `github_repository` resources from
    /// `session.config`, performs Single-Flight `environment_build` (`envb_*`) tracking in storage,
    /// enforces fail-closed Egress Admission (`INV-SEC7`), materializes the BuildKit/Snapshot layer
    /// stack, and claims the leased sandbox session.
    pub(super) async fn provision_session_environment(
        &self,
        key: &ThreadKey,
        session_config: &serde_json::Value,
        agent_spec: &serde_json::Value,
    ) -> Result<Arc<dyn EnvironmentSession>, String> {
        const ENV_TEMPLATE_KIND: &str = "environment_template";
        const ENV_BUILD_KIND: &str = "environment_build";

        let pinned_build_id = session_config
            .get("environment_build_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let env_id = session_config
            .get("environment_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        // Fast path: plain sessions with no environment template or build binding
        // Still enforces session-level `networking` / `vault_forward_rules` when present!
        if pinned_build_id.is_none() && env_id.is_none() {
            let prepared = self
                .prepare_session_egress(key, None, session_config, agent_spec, false)
                .await?;
            let (egress_proxy, egress_attachment, fence_guard) = match prepared {
                Some(p) => (Some(p.proxy), Some(p.attachment), p.fence_guard),
                None => (None, None, None),
            };
            let provisioned = self
                .env_factory
                .provision_and_claim_with_egress(
                    &key.session_id,
                    &key.thread_id,
                    None,
                    egress_attachment,
                )
                .await?;
            return Ok(match egress_proxy {
                Some(proxy) => Arc::new(EgressBoundEnvironmentSession {
                    inner: provisioned.session,
                    _egress_proxy: proxy,
                    fence_guard,
                }),
                None => provisioned.session,
            });
        }

        let sandbox_native_avail = self.env_factory.sandbox_native_available();
        let buildkit_avail = self.env_factory.buildkit_available();

        // Case A: Session explicitly pins a specific `environment_build_id` (`envb_*`)
        // Loads the parent `environment_id` so Egress Policy, IP Whitelist, and Vault Rules apply!
        if let Some(build_id) = pinned_build_id {
            let bond = self
                .storage
                .get_bond(&key.workspace_id, &build_id)
                .await
                .map_err(|e| format!("failed to load environment_build `{build_id}`: {e}"))?
                .filter(|b| b.kind == ENV_BUILD_KIND)
                .ok_or_else(|| format!("environment_build `{build_id}` not found"))?;
            let mut rec: EnvironmentBuildRecord = serde_json::from_value(bond.config)
                .map_err(|e| format!("corrupt environment_build `{build_id}`: {e}"))?;
            if rec.status == EnvironmentBuildStatus::Archived {
                return Err(format!("environment_build `{build_id}` is archived"));
            }
            let parent_env_bond = self
                .storage
                .get_bond(&key.workspace_id, &rec.environment_id)
                .await
                .ok()
                .flatten()
                .filter(|b| b.kind == ENV_TEMPLATE_KIND);
            let prepared = self
                .prepare_session_egress(
                    key,
                    parent_env_bond.as_ref().map(|b| &b.config),
                    session_config,
                    agent_spec,
                    true,
                )
                .await?;
            let (egress_proxy, egress_attachment, fence_guard) = match prepared {
                Some(p) => (Some(p.proxy), Some(p.attachment), p.fence_guard),
                None => (None, None, None),
            };

            let effective_backend = rec
                .strategy
                .resolve_backend_with_caps(sandbox_native_avail, buildkit_avail);
            let plan = EnvLayerStackPlan {
                strategy: rec.strategy,
                sandbox_native_available: sandbox_native_avail,
                buildkit_available: buildkit_avail,
                effective_backend,
                skip_layer_cache: rec.skip_layer_cache,
                layers: rec.layers.clone(),
                top_layer_key: rec.top_layer_key.clone(),
            };
            let provisioned = self
                .env_factory
                .provision_and_claim_with_egress(
                    &key.session_id,
                    &key.thread_id,
                    Some(&plan),
                    egress_attachment,
                )
                .await?;
            let now = self.now_ms();
            if rec.status == EnvironmentBuildStatus::Ready {
                rec.cache_hits = rec.cache_hits.saturating_add(1);
                rec.updated_at_ms = now;
            } else {
                let art_ref = provisioned
                    .artifact_ref
                    .unwrap_or_else(|| format!("local://{}", rec.top_layer_key));
                rec.backend = provisioned.backend;
                let _ = apply_environment_build_transition(
                    &mut rec,
                    EnvironmentBuildStatus::Ready,
                    Some(art_ref),
                    Some(true),
                    None,
                    now,
                );
            }
            let _ = self
                .storage
                .upsert_bond(BondRecord {
                    workspace_id: rec.workspace_id.clone(),
                    bond_id: rec.id.clone(),
                    kind: ENV_BUILD_KIND.to_string(),
                    endpoint: rec.top_layer_key.clone(),
                    config: serde_json::to_value(&rec).unwrap_or_else(|_| serde_json::json!({})),
                    status: rec.status.as_str().to_string(),
                    created_at_ms: rec.created_at_ms,
                    updated_at_ms: rec.updated_at_ms,
                })
                .await;
            return Ok(match egress_proxy {
                Some(proxy) => Arc::new(EgressBoundEnvironmentSession {
                    inner: provisioned.session,
                    _egress_proxy: proxy,
                    fence_guard,
                }),
                None => provisioned.session,
            });
        }

        // Case B: Session binds an `environment_id` (`env_*`) + optional `resources[github_repository]`
        let env_id = env_id.unwrap();
        let env_bond = self
            .storage
            .get_bond(&key.workspace_id, &env_id)
            .await
            .map_err(|e| format!("failed to load environment `{env_id}`: {e}"))?
            .filter(|b| b.kind == ENV_TEMPLATE_KIND)
            .ok_or_else(|| format!("environment `{env_id}` not found"))?;
        if env_bond.status == "archived" {
            return Err(format!("environment `{env_id}` is archived"));
        }

        let stored_strategy: EnvPrepStrategy = env_bond
            .config
            .get("prep_strategy")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let packages: EnvPackagesSpec = env_bond
            .config
            .get("config")
            .and_then(|c| c.get("packages"))
            .and_then(|p| serde_json::from_value(p.clone()).ok())
            .unwrap_or_default();

        // Always start HostEgressProxy for environment-bound sessions (including Unrestricted
        // for SSRF defense!) and run Fail-Closed Sandbox Egress Admission (`INV-SEC7`).
        let prepared = self
            .prepare_session_egress(key, Some(&env_bond.config), session_config, agent_spec, true)
            .await?;
        let (egress_proxy, egress_attachment, fence_guard) = match prepared {
            Some(p) => (Some(p.proxy), Some(p.attachment), p.fence_guard),
            None => (None, None, None),
        };

        let image_alias = env_bond
            .config
            .get("_oma")
            .and_then(|o| o.get("sandbox_image"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let github_repos = extract_github_repo_layers_from_session_config(session_config);
        let mut sanitized_repos = Vec::with_capacity(github_repos.len());
        for repo in &github_repos {
            sanitized_repos.push(SanitizedGithubRepoRef {
                url: sanitize_repo_url(&repo.url)?,
                resolved_commit_sha: validate_commit_sha(&repo.resolved_commit_sha)?,
                requested_ref: repo.requested_ref.clone(),
                mount_path: normalize_mount_path(&repo.mount_path)?,
                is_private: repo.is_private,
            });
        }

        let acp_install = resolve_environment_acp_install(&env_bond.config)?
            .or(resolve_environment_acp_install(session_config)?)
            .or(resolve_environment_acp_install(agent_spec)?);

        let plan = plan_environment_layer_stack(&EnvLayerPlanRequest {
            workspace_id: key.workspace_id.clone(),
            provider: env_bond.endpoint.clone(),
            base_image: image_alias
                .clone()
                .unwrap_or_else(|| "openma-base:latest".to_string()),
            image_alias,
            arch: None,
            strategy: stored_strategy,
            sandbox_native_available: sandbox_native_avail,
            buildkit_available: buildkit_avail,
            packages,
            pip_index_url: None,
            acp_install,
            github_repos,
            setup_version: None,
        })?;
        let parent_layer_key = plan.layers.last().and_then(|l| l.parent_layer_key.clone());

        // Single-Flight lookup/upsert of the `environment_build` entity in storage
        let existing_builds: Vec<EnvironmentBuildRecord> = self
            .storage
            .list_bonds(&key.workspace_id)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|b| b.kind == ENV_BUILD_KIND)
            .filter_map(|b| serde_json::from_value::<EnvironmentBuildRecord>(b.config).ok())
            .collect();

        let now = self.now_ms();
        let (mut build_rec, was_existing_reusable) = if !plan.skip_layer_cache {
            if let Some(hit) = existing_builds
                .iter()
                .find(|b| {
                    b.environment_id == env_id
                        && b.top_layer_key == plan.top_layer_key
                        && b.backend == plan.effective_backend
                        && b.status.is_single_flight_reusable()
                })
                .cloned()
            {
                (hit, true)
            } else {
                let parent_build_id = parent_layer_key.as_deref().and_then(|pkey| {
                    existing_builds
                        .iter()
                        .find(|b| {
                            b.environment_id == env_id
                                && b.top_layer_key == pkey
                                && b.status.is_single_flight_reusable()
                        })
                        .map(|b| b.id.clone())
                });
                let build_id = format!(
                    "envb_{}_{}",
                    now,
                    self.ev_seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                );
                let fresh = EnvironmentBuildRecord {
                    id: build_id,
                    record_type: "environment_build".to_string(),
                    workspace_id: key.workspace_id.clone(),
                    environment_id: env_id.clone(),
                    parent_build_id,
                    strategy: plan.strategy,
                    backend: plan.effective_backend,
                    status: EnvironmentBuildStatus::Building,
                    top_layer_key: plan.top_layer_key.clone(),
                    parent_layer_key,
                    skip_layer_cache: plan.skip_layer_cache,
                    layers: plan.layers.clone(),
                    github_repos: sanitized_repos,
                    artifact_ref: None,
                    secrets_scrubbed: false,
                    build_epoch: 1,
                    cache_hits: 0,
                    error_message: None,
                    metadata: serde_json::json!({ "auto_built_by_session": key.session_id }),
                    created_at_ms: now,
                    updated_at_ms: now,
                    completed_at_ms: None,
                    archived_at_ms: None,
                };
                let _ = self
                    .storage
                    .upsert_bond(BondRecord {
                        workspace_id: fresh.workspace_id.clone(),
                        bond_id: fresh.id.clone(),
                        kind: ENV_BUILD_KIND.to_string(),
                        endpoint: fresh.top_layer_key.clone(),
                        config: serde_json::to_value(&fresh)
                            .unwrap_or_else(|_| serde_json::json!({})),
                        status: fresh.status.as_str().to_string(),
                        created_at_ms: fresh.created_at_ms,
                        updated_at_ms: fresh.updated_at_ms,
                    })
                    .await;
                (fresh, false)
            }
        } else {
            // DirectLiveSetup skips layer cache completely
            let provisioned = self
                .env_factory
                .provision_and_claim_with_egress(
                    &key.session_id,
                    &key.thread_id,
                    Some(&plan),
                    egress_attachment,
                )
                .await?;
            return Ok(match egress_proxy {
                Some(proxy) => Arc::new(EgressBoundEnvironmentSession {
                    inner: provisioned.session,
                    _egress_proxy: proxy,
                    fence_guard,
                }),
                None => provisioned.session,
            });
        };

        // Materialize layers (Single-Flight deduplicated in LocalLayerCache / Remote Bridge) and boot!
        match self
            .env_factory
            .provision_and_claim_with_egress(
                &key.session_id,
                &key.thread_id,
                Some(&plan),
                egress_attachment,
            )
            .await
        {
            Ok(provisioned) => {
                let done_ms = self.now_ms();
                if was_existing_reusable && build_rec.status == EnvironmentBuildStatus::Ready {
                    build_rec.cache_hits = build_rec.cache_hits.saturating_add(1);
                    build_rec.updated_at_ms = done_ms;
                } else {
                    if was_existing_reusable {
                        build_rec.cache_hits = build_rec.cache_hits.saturating_add(1);
                    }
                    let art_ref = provisioned
                        .artifact_ref
                        .unwrap_or_else(|| format!("local://{}", build_rec.top_layer_key));
                    build_rec.backend = provisioned.backend;
                    let _ = apply_environment_build_transition(
                        &mut build_rec,
                        EnvironmentBuildStatus::Ready,
                        Some(art_ref),
                        Some(true),
                        None,
                        done_ms,
                    );
                }
                let _ = self
                    .storage
                    .upsert_bond(BondRecord {
                        workspace_id: build_rec.workspace_id.clone(),
                        bond_id: build_rec.id.clone(),
                        kind: ENV_BUILD_KIND.to_string(),
                        endpoint: build_rec.top_layer_key.clone(),
                        config: serde_json::to_value(&build_rec)
                            .unwrap_or_else(|_| serde_json::json!({})),
                        status: build_rec.status.as_str().to_string(),
                        created_at_ms: build_rec.created_at_ms,
                        updated_at_ms: build_rec.updated_at_ms,
                    })
                    .await;
                Ok(match egress_proxy {
                    Some(proxy) => Arc::new(EgressBoundEnvironmentSession {
                        inner: provisioned.session,
                        _egress_proxy: proxy,
                        fence_guard,
                    }),
                    None => provisioned.session,
                })
            }
            Err(err) => {
                let _ = apply_environment_build_transition(
                    &mut build_rec,
                    EnvironmentBuildStatus::Failed,
                    None,
                    None,
                    Some(err.clone()),
                    self.now_ms(),
                );
                let _ = self
                    .storage
                    .upsert_bond(BondRecord {
                        workspace_id: build_rec.workspace_id.clone(),
                        bond_id: build_rec.id.clone(),
                        kind: ENV_BUILD_KIND.to_string(),
                        endpoint: build_rec.top_layer_key.clone(),
                        config: serde_json::to_value(&build_rec)
                            .unwrap_or_else(|_| serde_json::json!({})),
                        status: build_rec.status.as_str().to_string(),
                        created_at_ms: build_rec.created_at_ms,
                        updated_at_ms: build_rec.updated_at_ms,
                    })
                    .await;
                Err(err)
            }
        }
    }
}
