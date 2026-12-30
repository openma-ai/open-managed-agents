//! Per-session Environment Bond provisioning, Single-Flight `environment_build` layer stack
//! materialization, and host-side `HostEgressProxy` RAII binding (`INV-SEC4`).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use openma_core::acp_harness::resolve_environment_acp_install;
use openma_core::egress::{EnvironmentNetworkPolicy, extract_vault_forward_rules};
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
use crate::egress_proxy::{EgressProxyConfig, HostEgressProxy};
use crate::ports::{EnvironmentSession, SandboxEgressAttachment};

/// Wraps an `EnvironmentSession` with a per-session host-side `HostEgressProxy` (`INV-SEC4`)
/// so the proxy shuts down automatically when the sandbox session is released/dropped.
struct EgressBoundEnvironmentSession {
    inner: Arc<dyn EnvironmentSession>,
    _egress_proxy: Arc<HostEgressProxy>,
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
        self.inner.release_and_tombstone()
    }
    fn runtime_egress_env(&self) -> BTreeMap<String, String> {
        self._egress_proxy.sandbox_env_vars()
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

impl EpisodeController {
    /// Resolves `environment_build_id` / `environment_id` + `github_repository` resources from
    /// `session.config`, performs Single-Flight `environment_build` (`envb_*`) tracking in storage,
    /// materializes the BuildKit/Snapshot layer stack, and claims the leased sandbox session.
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
        if pinned_build_id.is_none() && env_id.is_none() {
            return self
                .env_factory
                .provision_and_claim_with_plan(&key.session_id, &key.thread_id, None)
                .await
                .map(|p| p.session);
        }

        let sandbox_native_avail = self.env_factory.sandbox_native_available();
        let buildkit_avail = self.env_factory.buildkit_available();

        // Case A: Session explicitly pins a specific `environment_build_id` (`envb_*`)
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
                .provision_and_claim_with_plan(&key.session_id, &key.thread_id, Some(&plan))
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
            return Ok(provisioned.session);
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
        let net_policy = env_bond
            .config
            .get("config")
            .map(EnvironmentNetworkPolicy::from_environment_config)
            .unwrap_or_default();
        let mut vault_rules = extract_vault_forward_rules(&env_bond.config);
        vault_rules.extend(extract_vault_forward_rules(session_config));
        let needs_egress_proxy =
            !matches!(net_policy, EnvironmentNetworkPolicy::Unrestricted) || !vault_rules.is_empty();
        let (egress_proxy, egress_attachment) = if needs_egress_proxy {
            let mut proxy_cfg = EgressProxyConfig::new(&key.workspace_id, net_policy.clone())
                .with_vault_forward_rules(vault_rules);
            if let Some(ref vault) = self.vault {
                proxy_cfg = proxy_cfg.with_vault(Arc::clone(vault));
            }
            let proxy = Arc::new(HostEgressProxy::start(proxy_cfg).await?);
            let attachment = SandboxEgressAttachment {
                network_policy: Some(net_policy),
                egress_env: proxy.sandbox_env_vars(),
            };
            (Some(proxy), Some(attachment))
        } else {
            (None, None)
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
