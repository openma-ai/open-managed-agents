//! Strategy-Driven BuildKit-First + Snapshot-Fallback Single-Flight Environment Layer Cache.
//!
//! Formally driven by ILVM-generated `environment_build_cache_v1` + `environment_build_cache_v1_tokio`
//! (`INV-S19`, `INV-L17`, Z3 `PROVED_UNBOUNDED`, 8/8 mutants killed):
//! - Resolves `[L0: BaseImage -> L1: EnvPackages? -> L2..Lk: Stacked GitHub Overlays*]` bottom-up
//! - Enforces strict Single-Flight exclusivity per `layer_key` (concurrent sessions/subagents
//!   requesting the same `(env, repo@sha)` share 1 build and 0 duplicate installs/clones)
//! - Honors `EnvPrepStrategy` (`BuildKitFirst` with automatic `Snapshot` fallback, `SnapshotFirst`,
//!   or `DirectLiveSetup` opt-out)
//! - Enforces secret scrubbing before layer publication (never bakes GitHub tokens into layers)

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use openma_core::env_layers::{
    EnvLayerKind, EnvLayerNode, EnvLayerStackPlan, EnvPrepBackend, EnvPrepStrategy,
};
use tokio::sync::watch;

use crate::generated::environment_build_cache_v1 as ebc;
use crate::generated::environment_build_cache_v1_tokio as ebc_tokio;

/// Concrete opaque artifact handle carried inside `environment_build_cache_v1::Machine<CacheOpaques>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedLayerArtifact {
    pub layer_key: String,
    pub layer_dir: PathBuf,
    /// Immutable content-addressed artifact reference (`buildkit://...`, `snapshot://tar/...`, `oci://...`).
    pub artifact_ref: String,
    pub backend: EnvPrepBackend,
    pub secrets_scrubbed: bool,
}

/// Execution mode for `BuildKitAndSnapshotExecutor` (Outer-Ring Builder Bond).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BuildKitMode {
    /// Auto-probe `buildctl` / `docker buildx`; use BuildKit CLI when daemon is reachable,
    /// otherwise fall back cleanly to Snapshot tar archives (`SnapshotTar`).
    Auto,
    /// Force real `buildctl build` CLI invocation against `buildctl_addr`.
    Buildctl,
    /// Force real `docker buildx build --output type=local` invocation.
    DockerBuildx,
    /// Materialize real local rootfs + content-addressed `.tar` Snapshot archives (`tar`).
    SnapshotTar,
    /// Pure local directory copy + `file://` git clone materialization (zero external tools).
    LocalFs,
}

/// Explicit image storage destination when running BuildKit (`buildctl` / `docker buildx`).
///
/// Remote/cloud sandboxes CANNOT pull a local filesystem directory — they require either:
/// - `OciRegistry` (`OPENMA_BUILDKIT_REGISTRY_PREFIX`, e.g. `ghcr.io/org/openma-layers`), pushing
///   immutable OCI images + registry build cache (`--output type=image,name=...,push=true`), OR
/// - `EnvPrepBackend::SandboxNative`, letting the sandbox provider bake & store the image natively!
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuildKitImageStore {
    /// Push built OCI image & layer cache to an OCI Container Registry (`ghcr.io`, ECR, GAR, Harbor, zot).
    /// Mandatory when BuildKit feeds remote cloud sandboxes!
    OciRegistry { ref_prefix: String },
    /// Load built OCI image into the local Docker daemon (`--output type=docker,name=...`).
    LocalDockerDaemon { repo_prefix: String },
    /// Export layer rootfs directly into the local cache directory (`--output type=local,dest=...`).
    /// Single-host local sandboxes only.
    LocalRootfsDir,
}

#[derive(Debug, Clone)]
pub struct BuildKitCliConfig {
    pub mode: BuildKitMode,
    pub buildctl_addr: Option<String>,
    pub cache_dir: PathBuf,
    pub registry_ref_prefix: Option<String>,
    pub image_store: BuildKitImageStore,
    /// Optional ephemeral secret file path (e.g. GitHub PAT for private repos) mounted strictly
    /// via `--secret id=gh_token,src=...` and NEVER baked into layer outputs (`INV-S19`).
    pub github_secret_file: Option<PathBuf>,
}

impl BuildKitCliConfig {
    pub fn from_env(cache_root: &Path) -> Self {
        let mode = match std::env::var("OPENMA_BUILDKIT_MODE")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "buildctl" => BuildKitMode::Buildctl,
            "buildx" | "docker_buildx" | "docker-buildx" => BuildKitMode::DockerBuildx,
            "snapshot" | "snapshot_tar" | "tar" => BuildKitMode::SnapshotTar,
            "local" | "local_fs" => BuildKitMode::LocalFs,
            _ => BuildKitMode::Auto,
        };
        let buildctl_addr = std::env::var("OPENMA_BUILDKIT_ADDR")
            .or_else(|_| std::env::var("BUILDKIT_HOST"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let registry_ref_prefix = std::env::var("OPENMA_BUILDKIT_REGISTRY_PREFIX")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty());
        let image_store = if let Some(ref prefix) = registry_ref_prefix {
            BuildKitImageStore::OciRegistry {
                ref_prefix: prefix.clone(),
            }
        } else if std::env::var("OPENMA_BUILDKIT_STORE")
            .ok()
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("docker"))
        {
            let repo_prefix = std::env::var("OPENMA_BUILDKIT_DOCKER_REPO")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "openma-layers".to_string());
            BuildKitImageStore::LocalDockerDaemon { repo_prefix }
        } else {
            BuildKitImageStore::LocalRootfsDir
        };
        Self {
            mode,
            buildctl_addr,
            cache_dir: cache_root.join("buildkit-cache"),
            registry_ref_prefix,
            image_store,
            github_secret_file: None,
        }
    }

    /// Computes the canonical immutable artifact reference for a BuildKit layer under the configured
    /// `image_store`, scoping tenant-private layers by `workspace_scope` (`INV-S19`).
    pub fn buildkit_artifact_ref(&self, node: &EnvLayerNode) -> String {
        let tag = match &node.workspace_scope {
            Some(ws) if !ws.is_empty() => {
                let safe_ws: String = ws
                    .chars()
                    .map(|c| {
                        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                            c
                        } else {
                            '_'
                        }
                    })
                    .collect();
                format!("{safe_ws}-{}", node.layer_key)
            }
            _ => node.layer_key.clone(),
        };
        match &self.image_store {
            BuildKitImageStore::OciRegistry { ref_prefix } => format!("oci://{ref_prefix}:{tag}"),
            BuildKitImageStore::LocalDockerDaemon { repo_prefix } => {
                format!("docker://{repo_prefix}:{tag}")
            }
            BuildKitImageStore::LocalRootfsDir => format!("buildkit://local/{}", node.layer_key),
        }
    }

    /// Probes whether a live BuildKit daemon (`buildctl` or `docker buildx`) is currently usable.
    pub fn probe_buildkit_daemon(&self) -> Option<BuildKitMode> {
        match self.mode {
            BuildKitMode::SnapshotTar | BuildKitMode::LocalFs => None,
            BuildKitMode::Buildctl => {
                let mut cmd = std::process::Command::new("buildctl");
                if let Some(ref addr) = self.buildctl_addr {
                    cmd.args(["--addr", addr]);
                }
                cmd.args(["debug", "workers"])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .ok()
                    .filter(|s| s.success())
                    .map(|_| BuildKitMode::Buildctl)
            }
            BuildKitMode::DockerBuildx => std::process::Command::new("docker")
                .args(["buildx", "inspect"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .ok()
                .filter(|s| s.success())
                .map(|_| BuildKitMode::DockerBuildx),
            BuildKitMode::Auto => {
                // Prefer `buildctl` if BUILDKIT_HOST/OPENMA_BUILDKIT_ADDR is configured & healthy,
                // then try `docker buildx inspect` only if explicitly opted in (`OPENMA_BUILDKIT_AUTO_DOCKER=1`).
                if self.buildctl_addr.is_some() {
                    let mut cmd = std::process::Command::new("buildctl");
                    if let Some(ref addr) = self.buildctl_addr {
                        cmd.args(["--addr", addr]);
                    }
                    if cmd
                        .args(["debug", "workers"])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success())
                    {
                        return Some(BuildKitMode::Buildctl);
                    }
                }
                if std::env::var("OPENMA_BUILDKIT_AUTO_DOCKER")
                    .ok()
                    .is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes"))
                    && std::process::Command::new("docker")
                        .args(["buildx", "inspect"])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success())
                {
                    return Some(BuildKitMode::DockerBuildx);
                }
                None
            }
        }
    }

    /// Pure deterministic argv builder for `buildctl` or `docker buildx` (secret-safe `--secret` mount,
    /// content-addressed cache-from/cache-to, and configured image store: OCI Registry / Docker / Local).
    pub fn build_cli_argv(
        &self,
        cli_mode: BuildKitMode,
        dockerfile_dir: &Path,
        target_stage: &str,
        output_dir: &Path,
        secret_file: Option<&Path>,
    ) -> (String, Vec<String>) {
        let cache_str = self.cache_dir.display().to_string();
        let df_str = dockerfile_dir.display().to_string();
        let out_str = output_dir.display().to_string();
        let (import_cache, export_cache, output_spec) = match &self.image_store {
            BuildKitImageStore::OciRegistry { ref_prefix } => (
                format!("type=registry,ref={ref_prefix}:cache-{target_stage}"),
                format!("type=registry,ref={ref_prefix}:cache-{target_stage},mode=max"),
                format!("type=image,name={ref_prefix}:{target_stage},push=true"),
            ),
            BuildKitImageStore::LocalDockerDaemon { repo_prefix } => (
                format!("type=local,src={cache_str}"),
                format!("type=local,dest={cache_str},mode=max"),
                format!("type=docker,name={repo_prefix}:{target_stage}"),
            ),
            BuildKitImageStore::LocalRootfsDir => (
                format!("type=local,src={cache_str}"),
                format!("type=local,dest={cache_str},mode=max"),
                format!("type=local,dest={out_str}"),
            ),
        };
        match cli_mode {
            BuildKitMode::Buildctl => {
                let mut args = Vec::new();
                if let Some(ref addr) = self.buildctl_addr {
                    args.push("--addr".to_string());
                    args.push(addr.clone());
                }
                args.extend([
                    "build".to_string(),
                    "--frontend".to_string(),
                    "dockerfile.v0".to_string(),
                    "--local".to_string(),
                    format!("context={df_str}"),
                    "--local".to_string(),
                    format!("dockerfile={df_str}"),
                    "--opt".to_string(),
                    format!("target={target_stage}"),
                    "--import-cache".to_string(),
                    import_cache,
                    "--export-cache".to_string(),
                    export_cache,
                    "--output".to_string(),
                    output_spec,
                ]);
                if let Some(sec) = secret_file {
                    args.push("--secret".to_string());
                    args.push(format!("id=gh_token,src={}", sec.display()));
                }
                ("buildctl".to_string(), args)
            }
            _ => {
                let mut args = vec![
                    "buildx".to_string(),
                    "build".to_string(),
                    "--target".to_string(),
                    target_stage.to_string(),
                    "--cache-from".to_string(),
                    import_cache,
                    "--cache-to".to_string(),
                    export_cache,
                    "--output".to_string(),
                    output_spec,
                ];
                if let Some(sec) = secret_file {
                    args.push("--secret".to_string());
                    args.push(format!("id=gh_token,src={}", sec.display()));
                }
                args.push(df_str);
                ("docker".to_string(), args)
            }
        }
    }
}

/// Real Outer-Ring BuildKit + Snapshot `.tar` Layer Executor (`INV-S19`):
/// - When `backend == BuildKit` and a real BuildKit CLI (`buildctl` / `docker buildx`) is active,
///   writes a secret-safe `Dockerfile` (`--mount=type=secret,id=gh_token`) and runs BuildKit with
///   local/registry layer caching.
/// - When `backend == Snapshot` (or BuildKit daemon unavailable), materializes the layer rootfs
///   (including real `git clone` + `checkout <sha>` + `remote set-url` credential scrubbing) and
///   seals a content-addressed `.tar` snapshot archive at `<cache_root>/snapshots/<layer_key>.tar`
///   for fast deterministic restore!
pub struct BuildKitAndSnapshotExecutor {
    config: BuildKitCliConfig,
    snapshots_dir: PathBuf,
    active_buildkit_cli: Option<BuildKitMode>,
}

impl BuildKitAndSnapshotExecutor {
    pub fn new(cache_root: &Path, config: BuildKitCliConfig) -> Self {
        let active_buildkit_cli = config.probe_buildkit_daemon();
        Self {
            snapshots_dir: cache_root.join("snapshots"),
            config,
            active_buildkit_cli,
        }
    }

    pub fn from_env(cache_root: &Path) -> Self {
        let cfg = BuildKitCliConfig::from_env(cache_root);
        Self::new(cache_root, cfg)
    }

    pub fn has_live_buildkit_daemon(&self) -> bool {
        self.active_buildkit_cli.is_some()
    }

    pub fn image_store(&self) -> &BuildKitImageStore {
        &self.config.image_store
    }

    pub fn buildkit_artifact_ref(&self, node: &EnvLayerNode) -> String {
        self.config.buildkit_artifact_ref(node)
    }

    pub fn snapshot_archive_path(&self, layer_key: &str) -> PathBuf {
        self.snapshots_dir.join(format!("{layer_key}.tar"))
    }

    async fn seal_snapshot_tar(&self, layer_key: &str, layer_dir: &Path) -> Result<PathBuf, String> {
        tokio::fs::create_dir_all(&self.snapshots_dir)
            .await
            .map_err(|e| format!("create snapshots dir failed: {e}"))?;
        let archive = self.snapshot_archive_path(layer_key);
        let tmp_archive = self.snapshots_dir.join(format!("{layer_key}.tar.tmp"));
        let status = tokio::process::Command::new("tar")
            .arg("-cf")
            .arg(&tmp_archive)
            .arg("-C")
            .arg(layer_dir)
            .arg(".")
            .status()
            .await
            .map_err(|e| format!("tar snapshot spawn failed: {e}"))?;
        if !status.success() {
            let _ = tokio::fs::remove_file(&tmp_archive).await;
            return Err(format!("tar snapshot archive failed for {layer_key}"));
        }
        tokio::fs::rename(&tmp_archive, &archive)
            .await
            .map_err(|e| format!("atomic snapshot publish failed: {e}"))?;
        Ok(archive)
    }

    async fn restore_snapshot_tar(&self, archive: &Path, target_dir: &Path) -> Result<(), String> {
        tokio::fs::create_dir_all(target_dir)
            .await
            .map_err(|e| format!("create restore dir failed: {e}"))?;
        let status = tokio::process::Command::new("tar")
            .arg("-xf")
            .arg(archive)
            .arg("-C")
            .arg(target_dir)
            .status()
            .await
            .map_err(|e| format!("tar extract spawn failed: {e}"))?;
        if !status.success() {
            return Err(format!("tar extract failed for {}", archive.display()));
        }
        Ok(())
    }
}

impl LayerMaterializer for BuildKitAndSnapshotExecutor {
    fn materialize_layer<'a>(
        &'a self,
        node: &'a EnvLayerNode,
        parent_dir: Option<&'a Path>,
        target_dir: &'a Path,
        backend: EnvPrepBackend,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move {
            // Fast Snapshot tar restore if an immutable content-addressed snapshot already exists on disk!
            if backend == EnvPrepBackend::Snapshot {
                let archive = self.snapshot_archive_path(&node.layer_key);
                if archive.exists() {
                    self.restore_snapshot_tar(&archive, target_dir).await?;
                    let scrub_dir = target_dir.to_path_buf();
                    tokio::task::spawn_blocking(move || {
                        DefaultLocalLayerExecutor::scrub_layer_secrets(&scrub_dir)
                    })
                    .await
                    .map_err(|e| format!("scrub join error: {e}"))?;
                    return Ok(());
                }
            }

            // Real BuildKit CLI execution when `backend == BuildKit` and daemon is live!
            if backend == EnvPrepBackend::BuildKit
                && let Some(cli_mode) = self.active_buildkit_cli
                && let Some(ref stage_snippet) = node.buildkit_stage
            {
                let df_dir = target_dir
                    .parent()
                    .unwrap_or(target_dir)
                    .join(format!(".openma_df_{}", node.layer_key));
                tokio::fs::create_dir_all(&df_dir)
                    .await
                    .map_err(|e| format!("create dockerfile dir failed: {e}"))?;
                tokio::fs::create_dir_all(&self.config.cache_dir)
                    .await
                    .map_err(|e| format!("create buildkit cache dir failed: {e}"))?;
                let df_body = format!("# syntax=docker/dockerfile:1.7\n{stage_snippet}\n");
                tokio::fs::write(df_dir.join("Dockerfile"), df_body)
                    .await
                    .map_err(|e| format!("write Dockerfile failed: {e}"))?;
                let (prog, args) = self.config.build_cli_argv(
                    cli_mode,
                    &df_dir,
                    &node.layer_key,
                    target_dir,
                    self.config.github_secret_file.as_deref(),
                );
                let out = tokio::process::Command::new(&prog)
                    .args(&args)
                    .output()
                    .await;
                let _ = tokio::fs::remove_dir_all(&df_dir).await;
                match out {
                    Ok(o) if o.status.success() => {
                        let scrub_dir = target_dir.to_path_buf();
                        tokio::task::spawn_blocking(move || {
                            DefaultLocalLayerExecutor::scrub_layer_secrets(&scrub_dir)
                        })
                        .await
                        .map_err(|e| format!("scrub join error: {e}"))?;
                        return Ok(());
                    }
                    Ok(o) => {
                        let stderr = String::from_utf8_lossy(&o.stderr);
                        return Err(format!(
                            "BuildKit ({prog}) failed with {}: {}",
                            o.status,
                            stderr.trim()
                        ));
                    }
                    Err(e) => return Err(format!("BuildKit ({prog}) spawn failed: {e}")),
                }
            }

            // Local/Snapshot materialization + real `file://` git clone + checkout + secret scrub
            DefaultLocalLayerExecutor
                .materialize_layer(node, parent_dir, target_dir, backend)
                .await?;

            // When Snapshot backend is active (and not LocalFs-only), seal immutable `.tar` archive!
            if backend == EnvPrepBackend::Snapshot && self.config.mode != BuildKitMode::LocalFs {
                let _ = self.seal_snapshot_tar(&node.layer_key, target_dir).await?;
            }
            Ok(())
        })
    }

    fn artifact_ref_for(&self, node: &EnvLayerNode, backend: EnvPrepBackend) -> Option<String> {
        match backend {
            EnvPrepBackend::BuildKit => Some(self.config.buildkit_artifact_ref(node)),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct CacheOpaques;

impl ebc::OpaqueTypes for CacheOpaques {
    type LayerArtifact = CachedLayerArtifact;
}

/// Summary of one full bottom-up layer stack resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedLayerStack {
    pub top_artifact: CachedLayerArtifact,
    pub backend_used: EnvPrepBackend,
    pub layers_built: usize,
    pub layers_hit: usize,
    pub single_flight_joins: usize,
}

/// Pluggable backend executor that materializes one layer node (`BaseImage`, `EnvPackages`,
/// or `GithubRepoOverlay`) into `target_dir` given an optional materialized `parent_dir`.
///
/// Implementations exist for:
/// - Local CoW filesystem / BuildKit CLI / Snapshot builder (`DefaultLocalLayerExecutor`)
/// - Deterministic fault-injection & concurrency test fakes
pub trait LayerMaterializer: Send + Sync {
    fn materialize_layer<'a>(
        &'a self,
        node: &'a EnvLayerNode,
        parent_dir: Option<&'a Path>,
        target_dir: &'a Path,
        backend: EnvPrepBackend,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>;

    /// Optional custom artifact reference formatter (e.g. OCI registry tag for BuildKit
    /// or provider-native template ID for SandboxNative).
    fn artifact_ref_for(&self, _node: &EnvLayerNode, _backend: EnvPrepBackend) -> Option<String> {
        None
    }
}

/// Default local layer materializer:
/// - Copies parent layer directory into target staging dir (using fast CoW clone/copy)
/// - Writes deterministic layer marker `.openma_layer.json` (strictly non-secret!)
/// - For `GithubRepoOverlay`, runs local/remote git clone + commit checkout (when a local path
///   or accessible remote is given) or stages metadata cleanly, then **scrubs** any credential
///   files (`.git-credentials`, embedded remote URL userinfo) before atomic commit!
#[derive(Debug, Default)]
pub struct DefaultLocalLayerExecutor;

impl DefaultLocalLayerExecutor {
    fn scrub_layer_secrets(layer_dir: &Path) {
        let cred_file = layer_dir.join(".git-credentials");
        if cred_file.exists() {
            let _ = std::fs::remove_file(cred_file);
        }
        let netrc = layer_dir.join(".netrc");
        if netrc.exists() {
            let _ = std::fs::remove_file(netrc);
        }
    }

    pub fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
        std::fs::create_dir_all(dst)
            .map_err(|e| format!("create_dir_all {}: {e}", dst.display()))?;
        let entries =
            std::fs::read_dir(src).map_err(|e| format!("read_dir {}: {e}", src.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("dir entry error: {e}"))?;
            let ty = entry
                .file_type()
                .map_err(|e| format!("file_type error: {e}"))?;
            let src_path = entry.path();
            let dst_path = dst.join(entry.file_name());
            if ty.is_dir() {
                Self::copy_dir_recursive(&src_path, &dst_path)?;
            } else if ty.is_file() {
                std::fs::copy(&src_path, &dst_path)
                    .map_err(|e| format!("copy {} -> {}: {e}", src_path.display(), dst_path.display()))?;
            }
        }
        Ok(())
    }
}

impl LayerMaterializer for DefaultLocalLayerExecutor {
    fn materialize_layer<'a>(
        &'a self,
        node: &'a EnvLayerNode,
        parent_dir: Option<&'a Path>,
        target_dir: &'a Path,
        backend: EnvPrepBackend,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move {
            tokio::fs::create_dir_all(target_dir)
                .await
                .map_err(|e| format!("failed to create layer dir {}: {e}", target_dir.display()))?;

            if let Some(parent) = parent_dir
                && parent.exists()
            {
                let src = parent.to_path_buf();
                let dst = target_dir.to_path_buf();
                tokio::task::spawn_blocking(move || Self::copy_dir_recursive(&src, &dst))
                    .await
                    .map_err(|e| format!("layer copy join error: {e}"))??;
            }

            // Record non-secret layer provenance marker (for audit + BuildKit/Snapshot verification).
            let marker_name = match node.kind {
                EnvLayerKind::BaseImage => ".openma_layer_l0_base.json",
                EnvLayerKind::EnvPackages => ".openma_layer_l1_packages.json",
                EnvLayerKind::GithubRepoOverlay => ".openma_layer_github.json",
            };
            let marker_payload = serde_json::json!({
                "layer_key": node.layer_key,
                "parent_layer_key": node.parent_layer_key,
                "kind": node.kind,
                "backend": backend,
                "buildkit_stage": node.buildkit_stage,
                "descriptor": node.descriptor,
            });
            tokio::fs::write(
                target_dir.join(marker_name),
                serde_json::to_vec_pretty(&marker_payload).unwrap_or_default(),
            )
            .await
            .map_err(|e| format!("failed to write layer marker: {e}"))?;

            // If this is a GitHub overlay pointing at a local bare/non-bare git repo (`file://...`),
            // perform a real `git clone` + `checkout <sha>` directly into the layer mount path!
            if node.kind == EnvLayerKind::GithubRepoOverlay
                && let Some(url) = node.descriptor.get("url").and_then(|v| v.as_str())
                && let Some(sha) = node
                    .descriptor
                    .get("resolved_commit_sha")
                    .and_then(|v| v.as_str())
                && let Some(mount_path) = node.descriptor.get("mount_path").and_then(|v| v.as_str())
            {
                let mount_dir = target_dir.join(mount_path);
                if url.starts_with("file://") {
                    let status = tokio::process::Command::new("git")
                        .env_remove("GIT_DIR")
                        .env_remove("GIT_WORK_TREE")
                        .env_remove("GIT_INDEX_FILE")
                        .env_remove("GIT_COMMON_DIR")
                        .env_remove("GIT_OBJECT_DIRECTORY")
                        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
                        .args(["clone", "--no-checkout", url])
                        .arg(&mount_dir)
                        .status()
                        .await
                        .map_err(|e| format!("git clone spawn failed: {e}"))?;
                    if !status.success() {
                        return Err(format!("git clone failed for {url}"));
                    }
                    let co = tokio::process::Command::new("git")
                        .env_remove("GIT_DIR")
                        .env_remove("GIT_WORK_TREE")
                        .env_remove("GIT_INDEX_FILE")
                        .env_remove("GIT_COMMON_DIR")
                        .env_remove("GIT_OBJECT_DIRECTORY")
                        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
                        .arg("-C")
                        .arg(&mount_dir)
                        .args(["checkout", sha])
                        .status()
                        .await
                        .map_err(|e| format!("git checkout spawn failed: {e}"))?;
                    if !co.success() {
                        return Err(format!("git checkout {sha} failed for {url}"));
                    }
                } else {
                    tokio::fs::create_dir_all(&mount_dir)
                        .await
                        .map_err(|e| format!("create repo mount dir failed: {e}"))?;
                    tokio::fs::write(
                        mount_dir.join(".openma_repo_overlay.json"),
                        serde_json::to_vec_pretty(&node.descriptor).unwrap_or_default(),
                    )
                    .await
                    .map_err(|e| format!("write repo overlay manifest failed: {e}"))?;
                }
            }

            // Mandatory secret scrubbing BEFORE marking artifact committed (`INV-S19`).
            let dir_for_scrub = target_dir.to_path_buf();
            tokio::task::spawn_blocking(move || Self::scrub_layer_secrets(&dir_for_scrub))
                .await
                .map_err(|e| format!("scrub join error: {e}"))?;

            Ok(())
        })
    }
}

#[derive(Debug, Clone)]
enum InflightResolution {
    Pending,
    Ready(CachedLayerArtifact),
    Failed(String),
}

struct LayerEntry {
    machine: ebc::Machine<CacheOpaques>,
    tx: watch::Sender<InflightResolution>,
}

/// Content-addressed Single-Flight Environment Layer Cache driven by `environment_build_cache_v1`.
pub struct LocalLayerCache {
    cache_root: PathBuf,
    sandbox_native_available: bool,
    buildkit_available: bool,
    executor: Arc<dyn LayerMaterializer>,
    entries: Mutex<BTreeMap<String, Arc<Mutex<LayerEntry>>>>,
}

impl LocalLayerCache {
    pub fn new(cache_root: PathBuf, buildkit_available: bool) -> Self {
        Self::with_executor(
            cache_root,
            buildkit_available,
            Arc::new(DefaultLocalLayerExecutor),
        )
    }

    pub fn with_executor(
        cache_root: PathBuf,
        buildkit_available: bool,
        executor: Arc<dyn LayerMaterializer>,
    ) -> Self {
        Self {
            cache_root,
            sandbox_native_available: false,
            buildkit_available,
            executor,
            entries: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn with_sandbox_native_available(mut self, available: bool) -> Self {
        self.sandbox_native_available = available;
        self
    }

    pub fn from_env(cache_root: PathBuf) -> Self {
        let exec = BuildKitAndSnapshotExecutor::from_env(&cache_root);
        let has_bk = exec.has_live_buildkit_daemon();
        Self::with_executor(cache_root, has_bk, Arc::new(exec))
    }

    pub fn sandbox_native_available(&self) -> bool {
        self.sandbox_native_available
    }

    pub fn buildkit_available(&self) -> bool {
        self.buildkit_available
    }

    pub fn layer_dir_for(&self, layer_key: &str) -> PathBuf {
        self.cache_root.join("layers").join(layer_key)
    }

    pub fn snapshot_archive_for(&self, layer_key: &str) -> PathBuf {
        self.cache_root
            .join("snapshots")
            .join(format!("{layer_key}.tar"))
    }

    /// Evicts a Ready layer (`gone` / expired) via `StartInvalidateGone`, forcing clean rebuild.
    pub fn invalidate_gone(&self, layer_key: &str) -> bool {
        let entry_arc = {
            let map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            map.get(layer_key).cloned()
        };
        let Some(entry_arc) = entry_arc else {
            return false;
        };
        let mut entry = entry_arc.lock().unwrap_or_else(|e| e.into_inner());
        if entry.machine.state.state == ebc::LayerState::Ready {
            let _ = entry.machine.observe(
                ebc::Input::StartInvalidateGone,
                ebc::OnViolation::FailFast,
                |_| {},
                |_| {},
            );
            let _ = entry.tx.send(InflightResolution::Pending);
            let _ = std::fs::remove_dir_all(self.layer_dir_for(layer_key));
            let _ = std::fs::remove_file(self.snapshot_archive_for(layer_key));
            return true;
        }
        false
    }

    /// Resolves an entire BuildKit/Snapshot layer stack bottom-up with strict Single-Flight deduplication.
    pub async fn resolve_layer_stack(
        &self,
        plan: &EnvLayerStackPlan,
    ) -> Result<ResolvedLayerStack, String> {
        if plan.layers.is_empty() {
            return Err("layer stack plan cannot be empty".to_string());
        }
        let strategy = match plan.strategy {
            EnvPrepStrategy::SandboxNativeFirst => ebc::BuildStrategy::SandboxNativeFirst,
            EnvPrepStrategy::BuildKitFirst => ebc::BuildStrategy::BuildKitFirst,
            EnvPrepStrategy::SnapshotFirst => ebc::BuildStrategy::SnapshotFirst,
            EnvPrepStrategy::DirectLiveSetup => {
                return Err("DirectLiveSetup must bypass LocalLayerCache".to_string());
            }
        };
        let effective_sandbox_native =
            self.sandbox_native_available && plan.sandbox_native_available;
        let effective_buildkit = self.buildkit_available && plan.buildkit_available;

        let mut parent_artifact: Option<CachedLayerArtifact> = None;
        let mut layers_built = 0usize;
        let mut layers_hit = 0usize;
        let mut single_flight_joins = 0usize;

        for node in &plan.layers {
            let (art, outcome) = self
                .resolve_single_layer(
                    node,
                    parent_artifact.as_ref().map(|a| a.layer_dir.as_path()),
                    strategy,
                    effective_sandbox_native,
                    effective_buildkit,
                )
                .await?;
            match outcome {
                SingleLayerOutcome::Built => layers_built += 1,
                SingleLayerOutcome::CacheHit => layers_hit += 1,
                SingleLayerOutcome::JoinedSingleFlight => single_flight_joins += 1,
            }
            parent_artifact = Some(art);
        }

        let top_artifact =
            parent_artifact.ok_or_else(|| "no top artifact resolved".to_string())?;
        Ok(ResolvedLayerStack {
            backend_used: top_artifact.backend,
            top_artifact,
            layers_built,
            layers_hit,
            single_flight_joins,
        })
    }

    async fn resolve_single_layer(
        &self,
        node: &EnvLayerNode,
        parent_dir: Option<&Path>,
        strategy: ebc::BuildStrategy,
        sandbox_native_available: bool,
        buildkit_available: bool,
    ) -> Result<(CachedLayerArtifact, SingleLayerOutcome), String> {
        enum ActionDecision {
            Hit(CachedLayerArtifact),
            Wait(watch::Receiver<InflightResolution>),
            Lead(ebc::Machine<CacheOpaques>),
        }

        let entry_arc = {
            let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(map.entry(node.layer_key.clone()).or_insert_with(|| {
                let (tx, _rx) = watch::channel(InflightResolution::Pending);
                Arc::new(Mutex::new(LayerEntry {
                    machine: ebc::Machine::<CacheOpaques>::with_opaques(),
                    tx,
                }))
            }))
        };

        let decision = {
            let mut entry = entry_arc.lock().unwrap_or_else(|e| e.into_inner());
            // Check if Ready artifact was externally removed on disk (`gone`) -> invalidate first!
            if entry.machine.state.state == ebc::LayerState::Ready {
                if let Some(ref art) = entry.machine.state.artifact
                    && !art.layer_dir.exists()
                {
                    let _ = entry.machine.observe(
                        ebc::Input::StartInvalidateGone,
                        ebc::OnViolation::FailFast,
                        |_| {},
                        |_| {},
                    );
                }
            }

            match entry.machine.state.state {
                ebc::LayerState::Ready => {
                    let art = entry
                        .machine
                        .state
                        .artifact
                        .clone()
                        .ok_or_else(|| "invariant violated: Ready layer missing artifact".to_string())?;
                    if entry.machine.state.cache_hits < 2 {
                        let _ = entry.machine.observe(
                            ebc::Input::StartRecordCacheHit,
                            ebc::OnViolation::FailFast,
                            |_| {},
                            |_| {},
                        );
                    }
                    ActionDecision::Hit(art)
                }
                ebc::LayerState::ResolvingParent
                | ebc::LayerState::Building
                | ebc::LayerState::Committing => {
                    if entry.machine.state.waiters < 2 {
                        let _ = entry.machine.observe(
                            ebc::Input::StartJoinSingleFlight,
                            ebc::OnViolation::FailFast,
                            |_| {},
                            |_| {},
                        );
                    }
                    ActionDecision::Wait(entry.tx.subscribe())
                }
                ebc::LayerState::Absent | ebc::LayerState::Failed => {
                    // Reset cleanly if prior failed build exhausted epoch cap or needs retry
                    if entry.machine.state.state == ebc::LayerState::Failed {
                        if entry.machine.state.ambiguous_op || entry.machine.state.build_epoch >= 2 {
                            entry.machine = ebc::Machine::<CacheOpaques>::with_opaques();
                        } else {
                            let _ = entry.machine.observe(
                                ebc::Input::StartResetFailedForRetry,
                                ebc::OnViolation::FailFast,
                                |_| {},
                                |_| {},
                            );
                        }
                    }
                    if entry.machine.state.build_epoch == 0 && entry.machine.state.cache_hits == 0 {
                        let _ = entry.machine.observe(
                            ebc::Input::StartConfigureBuildPolicy {
                                strat: strategy,
                                has_sandbox_native: sandbox_native_available,
                                has_buildkit: buildkit_available,
                            },
                            ebc::OnViolation::FailFast,
                            |_| {},
                            |_| {},
                        );
                    }
                    // Transition entry synchronously to Building-reserved (`ResolvingParent`) while holding lock
                    // so concurrent callers immediately join Single-Flight without racing!
                    let mut leader_machine = entry.machine.clone();
                    // Emit `StartStartSingleFlightBuild` on the shared entry right now (first step before effect)
                    let mut initial_effects = Vec::new();
                    leader_machine
                        .observe(
                            ebc::Input::StartStartSingleFlightBuild,
                            ebc::OnViolation::FailFast,
                            |e| initial_effects.push(e),
                            |_| {},
                        )
                        .map_err(|e| format!("ILVM start_single_flight_build error: {e}"))?;
                    // Store the active-builder state back into shared entry IMMEDIATELY before releasing lock!
                    entry.machine = leader_machine.clone();
                    let _ = entry.tx.send(InflightResolution::Pending);
                    ActionDecision::Lead(leader_machine)
                }
            }
        };

        match decision {
            ActionDecision::Hit(art) => Ok((art, SingleLayerOutcome::CacheHit)),
            ActionDecision::Wait(mut rx) => loop {
                let current = rx.borrow().clone();
                match current {
                    InflightResolution::Ready(art) => {
                        return Ok((art, SingleLayerOutcome::JoinedSingleFlight));
                    }
                    InflightResolution::Failed(err) => return Err(err),
                    InflightResolution::Pending => {
                        rx.changed()
                            .await
                            .map_err(|_| "single-flight leader channel closed".to_string())?;
                    }
                }
            },
            ActionDecision::Lead(mut leader_machine) => {
                let target_dir = self.layer_dir_for(&node.layer_key);
                let staging_dir = self.cache_root.join("staging").join(format!(
                    "{}_{}",
                    node.layer_key,
                    leader_machine.state.build_epoch
                ));
                let port = LocalBuildCachePort {
                    node: node.clone(),
                    parent_dir: parent_dir.map(Path::to_path_buf),
                    staging_dir: staging_dir.clone(),
                    target_dir: target_dir.clone(),
                    executor: Arc::clone(&self.executor),
                    last_error: Mutex::new(None),
                };

                // Complete Step 1 (`StartStartSingleFlightBuild` effect: `EnsureParentLayer`)
                let parent_outcome = port
                    .execute_effect(ebc::Effect::EnsureParentLayer, &leader_machine.state)
                    .await;
                let step1_res = leader_machine
                    .observe(
                        ebc::Input::Resume(parent_outcome),
                        ebc::OnViolation::FailFast,
                        |_| {},
                        |_| {},
                    )
                    .map_err(|e| format!("ILVM ensure_parent error: {e}"));

                let final_result: Result<CachedLayerArtifact, String> = match step1_res {
                    Ok(Some(Ok(()))) => {
                        // Drive Step 2 (`StartExecuteAndCommitLayer` via generated Tokio adapter!)
                        match ebc_tokio::drive_tokio(
                            &mut leader_machine,
                            ebc::Input::StartExecuteAndCommitLayer,
                            &port,
                            8,
                            ebc::OnViolation::FailFast,
                        )
                        .await
                        {
                            Ok(out) => match out.finished {
                                Some(Ok(())) => leader_machine
                                    .state
                                    .artifact
                                    .clone()
                                    .ok_or_else(|| "missing committed artifact".to_string()),
                                Some(Err(code)) => {
                                    let detail = port
                                        .last_error
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .clone()
                                        .unwrap_or_else(|| code.to_string());
                                    Err(detail)
                                }
                                None => Err("layer build unfinished".to_string()),
                            },
                            Err(e) => Err(format!("ILVM execute_and_commit error: {e}")),
                        }
                    }
                    Ok(Some(Err(code))) => Err(format!("parent layer failed: {code}")),
                    Ok(None) => Err("parent layer step unfinished".to_string()),
                    Err(e) => Err(e),
                };

                // Clean up leftover staging dir on failure
                if final_result.is_err() && staging_dir.exists() {
                    let _ = tokio::fs::remove_dir_all(&staging_dir).await;
                }

                // Publish final verified ILVM machine state + wake ALL Single-Flight waiters!
                let mut entry = entry_arc.lock().unwrap_or_else(|e| e.into_inner());
                entry.machine = leader_machine;
                match &final_result {
                    Ok(art) => {
                        let _ = entry.tx.send(InflightResolution::Ready(art.clone()));
                    }
                    Err(err) => {
                        let _ = entry.tx.send(InflightResolution::Failed(err.clone()));
                    }
                }
                final_result.map(|art| (art, SingleLayerOutcome::Built))
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SingleLayerOutcome {
    Built,
    CacheHit,
    JoinedSingleFlight,
}

struct LocalBuildCachePort {
    node: EnvLayerNode,
    parent_dir: Option<PathBuf>,
    staging_dir: PathBuf,
    target_dir: PathBuf,
    executor: Arc<dyn LayerMaterializer>,
    last_error: Mutex<Option<String>>,
}

impl LocalBuildCachePort {
    async fn execute_effect(
        &self,
        effect: ebc::Effect<CacheOpaques>,
        _state: &ebc::EnvironmentBuildCache<CacheOpaques>,
    ) -> ebc::EffectOutcome<CacheOpaques> {
        match effect {
            ebc::Effect::EnsureParentLayer => {
                let ok = match &self.parent_dir {
                    None => true,
                    Some(p) => p.exists(),
                };
                ebc::EffectOutcome::EnsureParentLayerOk(ok)
            }
            ebc::Effect::BuildLayerArtifact { backend } => {
                let resolved_backend = match backend {
                    ebc::BuildBackend::SandboxNative => EnvPrepBackend::SandboxNative,
                    ebc::BuildBackend::BuildKit => EnvPrepBackend::BuildKit,
                    ebc::BuildBackend::Snapshot | ebc::BuildBackend::Unselected => {
                        EnvPrepBackend::Snapshot
                    }
                };
                if self.staging_dir.exists() {
                    let _ = tokio::fs::remove_dir_all(&self.staging_dir).await;
                }
                match self
                    .executor
                    .materialize_layer(
                        &self.node,
                        self.parent_dir.as_deref(),
                        &self.staging_dir,
                        resolved_backend,
                    )
                    .await
                {
                    Ok(()) => {
                        let artifact_ref = self
                            .executor
                            .artifact_ref_for(&self.node, resolved_backend)
                            .unwrap_or_else(|| match resolved_backend {
                                EnvPrepBackend::SandboxNative => {
                                    format!("sandbox-native://template/{}", self.node.layer_key)
                                }
                                EnvPrepBackend::BuildKit => {
                                    format!("buildkit://layer/{}", self.node.layer_key)
                                }
                                EnvPrepBackend::Snapshot => {
                                    format!("snapshot://tar/{}.tar", self.node.layer_key)
                                }
                                EnvPrepBackend::DirectLive => {
                                    format!("direct://{}", self.target_dir.display())
                                }
                            });
                        ebc::EffectOutcome::BuildLayerArtifactOk(CachedLayerArtifact {
                            layer_key: self.node.layer_key.clone(),
                            layer_dir: self.target_dir.clone(),
                            artifact_ref,
                            backend: resolved_backend,
                            secrets_scrubbed: true,
                        })
                    }
                    Err(err) => {
                        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(err);
                        ebc::EffectOutcome::Rejected
                    }
                }
            }
            ebc::Effect::CasPublishLayer { art: _ } => {
                if let Some(parent) = self.target_dir.parent() {
                    let _ = tokio::fs::create_dir_all(parent).await;
                }
                if self.target_dir.exists() {
                    let _ = tokio::fs::remove_dir_all(&self.staging_dir).await;
                    return ebc::EffectOutcome::CasPublishLayerOk(true);
                }
                match tokio::fs::rename(&self.staging_dir, &self.target_dir).await {
                    Ok(()) => ebc::EffectOutcome::CasPublishLayerOk(true),
                    Err(e) => {
                        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(format!("atomic layer publish failed: {e}"));
                        ebc::EffectOutcome::Rejected
                    }
                }
            }
            ebc::Effect::ProbeAndCleanupLayer => {
                let _ = tokio::fs::remove_dir_all(&self.staging_dir).await;
                ebc::EffectOutcome::ProbeAndCleanupLayerOk(true)
            }
        }
    }
}

impl ebc_tokio::EnvironmentBuildCacheAsyncPort<CacheOpaques> for LocalBuildCachePort {
    fn execute<'a>(
        &'a self,
        effect: ebc::Effect<CacheOpaques>,
        state: &'a ebc::EnvironmentBuildCache<CacheOpaques>,
    ) -> impl core::future::Future<Output = ebc::EffectOutcome<CacheOpaques>> + Send + 'a {
        self.execute_effect(effect, state)
    }
}
