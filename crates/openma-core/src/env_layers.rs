//! Pure Sans-I/O BuildKit-First + Snapshot-Fallback Layered Environment DAG Planner (Ring 1).
//!
//! Computes deterministic, content-addressed, tenant-safe layer stacks:
//!   `L0 (BaseImage) -> L1 (EnvPackages + ACP Toolchain)? -> L2..Lk (Stacked GitHub Repo Overlays)*`
//!
//! Architectural invariants:
//! - `#![forbid(unsafe_code)]`, 100% `wasm32-unknown-unknown`-clean, zero external crypto crates
//!   (implements RFC-6234 SHA-256 directly so digests match BuildKit OCI & WebCrypto bit-for-bit).
//! - Pluggable preparation policy (`EnvPrepStrategy`):
//!     * `BuildKitFirst` (default): BuildKit layered cache when available, seamlessly falling back
//!       to `Snapshot` layered cache when BuildKit is unavailable.
//!     * `SnapshotFirst`: Snapshot-native Single-Flight layered cache.
//!     * `DirectLiveSetup`: explicit opt-out skipping layer cache and running live setup in-sandbox.
//! - Security (`INV-S19`): strips any embedded userinfo (`user:token@`) from repository URLs,
//!   forbids path traversal (`..` / absolute mount paths / NUL bytes), strictly scopes private
//!   or tenant GitHub layers by `workspace_id`, and flags `requires_secret_scrub = true` so
//!   BuildKit (`--mount=type=secret`) and Snapshot builders NEVER bake credentials into cached layers.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Bump whenever canonical setup/clone scripts inside cached layers change.
pub const ENV_LAYER_SETUP_VERSION: &str = "2026-12-28.1";

/// Pluggable Environment pre-boot materialization strategy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvPrepStrategy {
    /// Prefer the sandbox provider's own native image baking & storage (e.g., E2B Template,
    /// Daytona Declarative Image / Snapshot Builder, Modal Image — zero external OCI registry
    /// required), falling back to `BuildKit` (OCI registry / local) and then runtime `Snapshot`.
    SandboxNativeFirst,
    /// BuildKit-first Single-Flight layered cache (requires OCI registry for remote clouds or
    /// local rootfs/docker store); falls back cleanly to `SandboxNative` when available and
    /// then runtime `Snapshot`.
    #[default]
    BuildKitFirst,
    /// Snapshot-native Single-Flight layered cache (provider disk checkpoint/fork or `.tar`).
    SnapshotFirst,
    /// Explicit opt-out: skip layer cache, boot base image directly, run live setup inside sandbox.
    DirectLiveSetup,
}

/// Concrete materialization backend selected for a given `(strategy, sandbox_native_available, buildkit_available)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvPrepBackend {
    /// Sandbox provider's own built-in image baker & image store (zero external OCI registry).
    SandboxNative,
    /// Self-hosted / external BuildKit (`buildctl` / `docker buildx`) pushing to OCI registry or local store.
    BuildKit,
    /// Runtime disk snapshot / checkpoint / fork (Mabox disk fork, E2B/OpenSandbox createSnapshot, local `.tar`).
    Snapshot,
    /// Skip layer cache and run live setup inside the running sandbox.
    DirectLive,
}

impl EnvPrepStrategy {
    /// Deterministic strategy resolution matching `INV_EBC_STRATEGY_RESPECTED`.
    pub const fn resolve_backend_with_caps(
        self,
        sandbox_native_available: bool,
        buildkit_available: bool,
    ) -> EnvPrepBackend {
        match self {
            Self::SandboxNativeFirst if sandbox_native_available => EnvPrepBackend::SandboxNative,
            Self::SandboxNativeFirst if buildkit_available => EnvPrepBackend::BuildKit,
            Self::SandboxNativeFirst => EnvPrepBackend::Snapshot,
            Self::BuildKitFirst if buildkit_available => EnvPrepBackend::BuildKit,
            Self::BuildKitFirst if sandbox_native_available => EnvPrepBackend::SandboxNative,
            Self::BuildKitFirst | Self::SnapshotFirst => EnvPrepBackend::Snapshot,
            Self::DirectLiveSetup => EnvPrepBackend::DirectLive,
        }
    }

    /// Shorthand resolver when only `buildkit_available` is known (`sandbox_native_available = false`).
    pub const fn resolve_backend(self, buildkit_available: bool) -> EnvPrepBackend {
        self.resolve_backend_with_caps(false, buildkit_available)
    }

    pub const fn uses_layer_cache(self) -> bool {
        !matches!(self, Self::DirectLiveSetup)
    }
}

/// Ordered package installation spec (install order is preserved in the content hash).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvPackagesSpec {
    #[serde(default)]
    pub apt: Vec<String>,
    #[serde(default)]
    pub pip: Vec<String>,
    #[serde(default)]
    pub npm: Vec<String>,
    #[serde(default)]
    pub cargo: Vec<String>,
    #[serde(default)]
    pub go: Vec<String>,
    #[serde(default)]
    pub gem: Vec<String>,
}

impl EnvPackagesSpec {
    pub fn is_empty(&self) -> bool {
        self.apt.is_empty()
            && self.pip.is_empty()
            && self.npm.is_empty()
            && self.cargo.is_empty()
            && self.go.is_empty()
            && self.gem.is_empty()
    }
}

/// Optional pinned ACP harness toolchain installed into the Environment Packages layer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvAcpInstallSpec {
    pub package: String,
    pub version: String,
    pub node_major: u32,
    #[serde(default)]
    pub peer_packages: Vec<String>,
}

/// GitHub (or Git) repository resource stacked as an additional BuildKit / Snapshot overlay layer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubRepoLayerInput {
    /// Repository URL (any embedded `user:token@` credentials are stripped before hashing).
    pub url: String,
    /// Concrete commit SHA (or resolved branch HEAD SHA) for content-addressed caching.
    pub resolved_commit_sha: String,
    /// Optional symbolic ref name for diagnostics only (never replaces `resolved_commit_sha`).
    #[serde(default)]
    pub requested_ref: Option<String>,
    /// Relative mount path inside the sandbox workspace (e.g. `"repo"` or `"repos/app"`).
    #[serde(default = "default_repo_mount_path")]
    pub mount_path: String,
    /// True when the repo requires auth (strictly isolated per `workspace_id` and scrubbed).
    #[serde(default = "default_true")]
    pub is_private: bool,
}

fn default_repo_mount_path() -> String {
    "repo".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvLayerKind {
    BaseImage,
    EnvPackages,
    GithubRepoOverlay,
}

/// Single content-addressed layer node in the BuildKit / Snapshot DAG.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvLayerNode {
    pub kind: EnvLayerKind,
    /// Content-addressed SHA-256 hex digest chaining `parent_layer_key` + canonical recipe.
    pub layer_key: String,
    pub parent_layer_key: Option<String>,
    /// Tenant scope bound into `layer_key` (always `Some(workspace_id)` for private repos / packages).
    pub workspace_scope: Option<String>,
    /// When true, builder MUST scrub credentials / mount ephemeral secrets before layer commit.
    pub requires_secret_scrub: bool,
    /// Non-secret canonical recipe executed by BuildKit or Snapshot builder.
    pub descriptor: serde_json::Value,
    /// Deterministic BuildKit Dockerfile stage snippet (secret-safe `--mount=type=secret`).
    pub buildkit_stage: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvLayerPlanRequest {
    pub workspace_id: String,
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default = "default_base_image")]
    pub base_image: String,
    #[serde(default)]
    pub image_alias: Option<String>,
    #[serde(default)]
    pub arch: Option<String>,
    #[serde(default)]
    pub strategy: EnvPrepStrategy,
    /// True when the target sandbox provider exposes native image baking & storage
    /// (e.g. E2B Template.build, Daytona Image/Snapshot Builder, Modal Image — zero OCI registry needed).
    #[serde(default)]
    pub sandbox_native_available: bool,
    #[serde(default = "default_true")]
    pub buildkit_available: bool,
    #[serde(default)]
    pub packages: EnvPackagesSpec,
    #[serde(default)]
    pub pip_index_url: Option<String>,
    #[serde(default)]
    pub acp_install: Option<EnvAcpInstallSpec>,
    #[serde(default)]
    pub github_repos: Vec<GithubRepoLayerInput>,
    #[serde(default)]
    pub setup_version: Option<String>,
}

fn default_provider() -> String {
    "local".to_string()
}

fn default_base_image() -> String {
    "openma-base:latest".to_string()
}

/// Complete deterministic pre-boot materialization plan shared across Rust, Vercel, and Cloudflare.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvLayerStackPlan {
    pub strategy: EnvPrepStrategy,
    #[serde(default)]
    pub sandbox_native_available: bool,
    pub buildkit_available: bool,
    pub effective_backend: EnvPrepBackend,
    pub skip_layer_cache: bool,
    pub layers: Vec<EnvLayerNode>,
    pub top_layer_key: String,
}

/// Lifecycle state of a first-class `environment_build` (`envb_*`) entity (`INV-S19`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentBuildStatus {
    Pending,
    Building,
    Ready,
    Failed,
    Gone,
    Archived,
}

impl EnvironmentBuildStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Building => "building",
            Self::Ready => "ready",
            Self::Failed => "failed",
            Self::Gone => "gone",
            Self::Archived => "archived",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "pending" => Ok(Self::Pending),
            "building" => Ok(Self::Building),
            "ready" => Ok(Self::Ready),
            "failed" => Ok(Self::Failed),
            "gone" => Ok(Self::Gone),
            "archived" => Ok(Self::Archived),
            other => Err(format!(
                "invalid environment_build status `{other}` (expected pending|building|ready|failed|gone|archived)"
            )),
        }
    }

    pub const fn is_single_flight_reusable(self) -> bool {
        matches!(self, Self::Building | Self::Ready)
    }
}

/// Sanitized GitHub repository overlay reference stored on an `environment_build` (zero credentials).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizedGithubRepoRef {
    pub url: String,
    pub resolved_commit_sha: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_ref: Option<String>,
    pub mount_path: String,
    pub is_private: bool,
}

/// First-class `environment_build` (`envb_*`) entity: content-addressed BuildKit/Snapshot
/// materialization of an `environment` (`env_*`) plus optional stacked GitHub repo overlays.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvironmentBuildRecord {
    pub id: String,
    #[serde(rename = "type")]
    pub record_type: String,
    pub workspace_id: String,
    pub environment_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_build_id: Option<String>,
    pub strategy: EnvPrepStrategy,
    pub backend: EnvPrepBackend,
    pub status: EnvironmentBuildStatus,
    pub top_layer_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_layer_key: Option<String>,
    pub skip_layer_cache: bool,
    pub layers: Vec<EnvLayerNode>,
    #[serde(default)]
    pub github_repos: Vec<SanitizedGithubRepoRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_ref: Option<String>,
    pub secrets_scrubbed: bool,
    pub build_epoch: u64,
    pub cache_hits: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default)]
    pub metadata: serde_json::Value,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
}

/// Validates and applies a state transition on an `EnvironmentBuildRecord`, strictly enforcing
/// `INV-S19` (`INV_EBC_SECRETS_SCRUBBED_BEFORE_READY`, `invalidate_gone`, absorbing `Archived`).
pub fn apply_environment_build_transition(
    rec: &mut EnvironmentBuildRecord,
    next_status: EnvironmentBuildStatus,
    artifact_ref: Option<String>,
    secrets_scrubbed: Option<bool>,
    error_message: Option<String>,
    now_ms: i64,
) -> Result<(), String> {
    if rec.status == EnvironmentBuildStatus::Archived && next_status != EnvironmentBuildStatus::Archived {
        return Err("archived environment_build is terminal and cannot transition".to_string());
    }
    match next_status {
        EnvironmentBuildStatus::Ready => {
            if !matches!(
                rec.status,
                EnvironmentBuildStatus::Pending
                    | EnvironmentBuildStatus::Building
                    | EnvironmentBuildStatus::Ready
            ) {
                return Err(format!(
                    "cannot transition environment_build from `{}` to `ready`",
                    rec.status.as_str()
                ));
            }
            let scrubbed = secrets_scrubbed.unwrap_or(rec.secrets_scrubbed);
            let art = artifact_ref
                .or_else(|| rec.artifact_ref.clone())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            if !scrubbed {
                return Err(
                    "INV-S19: environment_build cannot transition to `ready` with secrets_scrubbed=false"
                        .to_string(),
                );
            }
            let Some(art_ref) = art else {
                return Err(
                    "INV-S19: environment_build cannot transition to `ready` without non-empty artifact_ref"
                        .to_string(),
                );
            };
            rec.status = EnvironmentBuildStatus::Ready;
            rec.artifact_ref = Some(art_ref);
            rec.secrets_scrubbed = true;
            rec.error_message = None;
            rec.completed_at_ms = Some(now_ms);
            rec.updated_at_ms = now_ms;
        }
        EnvironmentBuildStatus::Failed => {
            rec.status = EnvironmentBuildStatus::Failed;
            rec.artifact_ref = None;
            rec.secrets_scrubbed = false;
            rec.error_message = error_message.or_else(|| Some("build_failed".to_string()));
            rec.updated_at_ms = now_ms;
        }
        EnvironmentBuildStatus::Gone => {
            rec.status = EnvironmentBuildStatus::Gone;
            rec.artifact_ref = None;
            rec.secrets_scrubbed = false;
            rec.updated_at_ms = now_ms;
        }
        EnvironmentBuildStatus::Archived => {
            rec.status = EnvironmentBuildStatus::Archived;
            rec.archived_at_ms.get_or_insert(now_ms);
            rec.updated_at_ms = now_ms;
        }
        EnvironmentBuildStatus::Building => {
            if !matches!(
                rec.status,
                EnvironmentBuildStatus::Pending
                    | EnvironmentBuildStatus::Failed
                    | EnvironmentBuildStatus::Gone
            ) {
                return Err(format!(
                    "cannot start building from status `{}`",
                    rec.status.as_str()
                ));
            }
            rec.status = EnvironmentBuildStatus::Building;
            rec.build_epoch = rec.build_epoch.saturating_add(1).max(1);
            rec.artifact_ref = None;
            rec.secrets_scrubbed = false;
            rec.error_message = None;
            rec.updated_at_ms = now_ms;
        }
        EnvironmentBuildStatus::Pending => {
            return Err("cannot transition environment_build back to `pending`".to_string());
        }
    }
    Ok(())
}

/// Strips any embedded `user:pass@` credentials from an HTTP(S)/SSH URL and normalizes trailing `.git` / `/`.
pub fn sanitize_repo_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().any(char::is_whitespace) {
        return Err("repository url cannot be empty or contain whitespace/NUL".to_string());
    }
    let cleaned = if let Some(scheme_pos) = trimmed.find("://") {
        let scheme = &trimmed[..scheme_pos + 3];
        let rest = &trimmed[scheme_pos + 3..];
        let authority_end = rest.find('/').unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        let path = &rest[authority_end..];
        if scheme.eq_ignore_ascii_case("file://") {
            if path.is_empty() {
                return Err(format!("invalid file repository url `{trimmed}`: empty path"));
            }
            format!("file://{path}")
        } else {
            let host_only = match authority.rfind('@') {
                Some(at_idx) => &authority[at_idx + 1..],
                None => authority,
            };
            if host_only.is_empty() {
                return Err(format!("invalid repository url `{trimmed}`: empty host"));
            }
            format!("{scheme}{host_only}{path}")
        }
    } else {
        trimmed.to_string()
    };
    let no_slash = cleaned.trim_end_matches('/');
    let canonical = no_slash.strip_suffix(".git").unwrap_or(no_slash);
    if canonical.is_empty() {
        return Err("repository url is empty after normalization".to_string());
    }
    Ok(canonical.to_string())
}

/// Normalizes a confined relative mount path inside the sandbox root (forbids `/`, `..`, `\`, NUL).
pub fn normalize_mount_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("repo".to_string());
    }
    if trimmed.starts_with('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err(format!("mount_path `{raw}` must be a confined relative path"));
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("mount_path `{raw}` cannot contain parent traversal `..`"));
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return Ok("repo".to_string());
    }
    Ok(parts.join("/"))
}

/// Validates a resolved commit SHA / immutable revision digest (forbids shell metacharacters).
pub fn validate_commit_sha(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("resolved_commit_sha must be 1..=128 characters".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(format!(
            "resolved_commit_sha `{trimmed}` contains forbidden characters"
        ));
    }
    Ok(trimmed.to_string())
}

/// Plans the ordered, content-addressed BuildKit / Snapshot layer stack for Environment startup.
pub fn plan_environment_layer_stack(
    req: &EnvLayerPlanRequest,
) -> Result<EnvLayerStackPlan, String> {
    if req.workspace_id.trim().is_empty() {
        return Err("workspace_id cannot be empty".to_string());
    }
    let provider = req.provider.trim();
    let base_image = req.base_image.trim();
    if provider.is_empty() || base_image.is_empty() {
        return Err("provider and base_image cannot be empty".to_string());
    }
    let arch = req
        .arch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("linux/amd64");
    let setup_version = req
        .setup_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(ENV_LAYER_SETUP_VERSION);

    let effective_backend = req
        .strategy
        .resolve_backend_with_caps(req.sandbox_native_available, req.buildkit_available);
    let mut layers: Vec<EnvLayerNode> = Vec::new();

    // L0: BaseImage
    let base_desc = serde_json::json!({
        "v": 1,
        "kind": "base_image",
        "provider": provider,
        "image": base_image,
        "image_alias": req.image_alias,
        "arch": arch,
    });
    let base_key = format!("l0_{}", sha256_hex(base_desc.to_string().as_bytes()));
    layers.push(EnvLayerNode {
        kind: EnvLayerKind::BaseImage,
        layer_key: base_key.clone(),
        parent_layer_key: None,
        workspace_scope: None,
        requires_secret_scrub: false,
        descriptor: base_desc,
        buildkit_stage: Some(format!("FROM {base_image} AS {base_key}")),
    });

    let mut parent_key = base_key;

    // L1: Optional EnvPackages + ACP Toolchain layer
    if !req.packages.is_empty() || req.acp_install.is_some() {
        let pip_index_hash = req
            .pip_index_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|u| sha256_hex(u.as_bytes()));
        let pkg_desc = serde_json::json!({
            "v": 1,
            "kind": "env_packages",
            "workspace_id": req.workspace_id,
            "parent": parent_key,
            "setup_version": setup_version,
            "packages": req.packages,
            "pip_index_sha256": pip_index_hash,
            "acp_install": req.acp_install,
        });
        let pkg_key = format!("l1_{}", sha256_hex(pkg_desc.to_string().as_bytes()));
        let mut run_cmds = Vec::new();
        if !req.packages.apt.is_empty() {
            run_cmds.push(format!("apt-get update && apt-get install -y --no-install-recommends {}", req.packages.apt.join(" ")));
        }
        if !req.packages.pip.is_empty() {
            run_cmds.push(format!("pip install --no-cache-dir {}", req.packages.pip.join(" ")));
        }
        if !req.packages.npm.is_empty() {
            run_cmds.push(format!("npm install -g {}", req.packages.npm.join(" ")));
        }
        if !req.packages.cargo.is_empty() {
            run_cmds.push(format!("cargo install {}", req.packages.cargo.join(" ")));
        }
        if !req.packages.go.is_empty() {
            for pkg in &req.packages.go {
                run_cmds.push(format!("go install {pkg}"));
            }
        }
        if !req.packages.gem.is_empty() {
            run_cmds.push(format!("gem install {}", req.packages.gem.join(" ")));
        }
        if let Some(ref acp) = req.acp_install {
            run_cmds.push(format!("npm install -g {}@{}", acp.package, acp.version));
        }
        let stage = format!(
            "FROM {parent_key} AS {pkg_key}\nRUN {}",
            if run_cmds.is_empty() {
                "true".to_string()
            } else {
                run_cmds.join(" && ")
            }
        );
        layers.push(EnvLayerNode {
            kind: EnvLayerKind::EnvPackages,
            layer_key: pkg_key.clone(),
            parent_layer_key: Some(parent_key),
            workspace_scope: Some(req.workspace_id.clone()),
            requires_secret_scrub: pip_index_hash.is_some(),
            descriptor: pkg_desc,
            buildkit_stage: Some(stage),
        });
        parent_key = pkg_key;
    }

    // L2..Lk: Deterministic stacked GitHub Repo Overlays ("遇到 github 也是叠一层 buildkit")
    let mut normalized_repos: BTreeMap<(String, String), (String, Option<String>, bool)> =
        BTreeMap::new();
    for repo in &req.github_repos {
        let clean_url = sanitize_repo_url(&repo.url)?;
        let mount = normalize_mount_path(&repo.mount_path)?;
        let sha = validate_commit_sha(&repo.resolved_commit_sha)?;
        if normalized_repos.contains_key(&(mount.clone(), clean_url.clone())) {
            continue;
        }
        normalized_repos.insert(
            (mount, clean_url),
            (sha, repo.requested_ref.clone(), repo.is_private),
        );
    }

    for (idx, ((mount_path, clean_url), (commit_sha, requested_ref, is_private))) in
        normalized_repos.into_iter().enumerate()
    {
        // Always scope by workspace_id so tenant B can never hit tenant A's private repo cache.
        let repo_desc = serde_json::json!({
            "v": 1,
            "kind": "github_repo_overlay",
            "workspace_id": req.workspace_id,
            "parent": parent_key,
            "setup_version": setup_version,
            "url": clean_url,
            "resolved_commit_sha": commit_sha,
            "mount_path": mount_path,
            "is_private": is_private,
            "requested_ref": requested_ref,
        });
        let repo_key = format!("l{}_{}", 2 + idx, sha256_hex(repo_desc.to_string().as_bytes()));
        let stage = if is_private {
            format!(
                "FROM {parent_key} AS {repo_key}\nRUN --mount=type=secret,id=gh_token sh -c 'git clone --no-checkout {clean_url} /workspace/{mount_path} && git -C /workspace/{mount_path} checkout {commit_sha} && git -C /workspace/{mount_path} remote set-url origin {clean_url}'"
            )
        } else {
            format!(
                "FROM {parent_key} AS {repo_key}\nRUN git clone --no-checkout {clean_url} /workspace/{mount_path} && git -C /workspace/{mount_path} checkout {commit_sha}"
            )
        };
        layers.push(EnvLayerNode {
            kind: EnvLayerKind::GithubRepoOverlay,
            layer_key: repo_key.clone(),
            parent_layer_key: Some(parent_key),
            workspace_scope: Some(req.workspace_id.clone()),
            requires_secret_scrub: true,
            descriptor: repo_desc,
            buildkit_stage: Some(stage),
        });
        parent_key = repo_key;
    }

    Ok(EnvLayerStackPlan {
        strategy: req.strategy,
        sandbox_native_available: req.sandbox_native_available,
        buildkit_available: req.buildkit_available,
        effective_backend,
        skip_layer_cache: !req.strategy.uses_layer_cache(),
        layers,
        top_layer_key: parent_key,
    })
}

/// Renders a provider-agnostic declarative recipe for Sandbox-Native image bakers
/// (E2B `Template()`, Daytona `Image` / `snapshot.create`, Modal `Image`, etc.)
/// alongside the deterministic multi-stage Dockerfile (`INV-S19` secret-safe).
pub fn render_sandbox_native_recipe(plan: &EnvLayerStackPlan) -> serde_json::Value {
    let base_image = plan
        .layers
        .iter()
        .find(|l| l.kind == EnvLayerKind::BaseImage)
        .and_then(|l| {
            l.descriptor
                .get("image")
                .or_else(|| l.descriptor.get("base_image"))
        })
        .and_then(|v| v.as_str())
        .unwrap_or("openma-base:latest");
    let mut steps: Vec<serde_json::Value> = Vec::new();
    for node in &plan.layers {
        match node.kind {
            EnvLayerKind::BaseImage => {}
            EnvLayerKind::EnvPackages => {
                if let Some(pkgs) = node.descriptor.get("packages") {
                    for mgr in ["apt", "pip", "npm", "cargo", "go", "gem"] {
                        if let Some(arr) = pkgs.get(mgr).and_then(|v| v.as_array())
                            && !arr.is_empty()
                        {
                            steps.push(serde_json::json!({
                                "kind": mgr,
                                "layer_key": node.layer_key,
                                "packages": arr,
                            }));
                        }
                    }
                }
                if let Some(acp) = node.descriptor.get("acp_install")
                    && !acp.is_null()
                {
                    steps.push(serde_json::json!({
                        "kind": "acp_install",
                        "layer_key": node.layer_key,
                        "spec": acp,
                    }));
                }
            }
            EnvLayerKind::GithubRepoOverlay => {
                steps.push(serde_json::json!({
                    "kind": "github_repo_overlay",
                    "layer_key": node.layer_key,
                    "url": node.descriptor.get("url"),
                    "resolved_commit_sha": node.descriptor.get("resolved_commit_sha"),
                    "mount_path": node.descriptor.get("mount_path"),
                    "is_private": node.descriptor.get("is_private").and_then(|v| v.as_bool()).unwrap_or(true),
                    "requires_secret_scrub": node.requires_secret_scrub,
                }));
            }
        }
    }
    serde_json::json!({
        "base_image": base_image,
        "top_layer_key": plan.top_layer_key,
        "strategy": plan.strategy,
        "effective_backend": plan.effective_backend,
        "requires_secret_scrub": plan.layers.iter().any(|l| l.requires_secret_scrub),
        "steps": steps,
        "dockerfile": render_buildkit_dockerfile(plan),
    })
}

/// Renders a deterministic, secret-safe BuildKit multi-stage Dockerfile (`# syntax=docker/dockerfile:1.7`)
/// from an `EnvLayerStackPlan`. Never embeds credentials in `ENV`, `ARG`, or `RUN` lines (`INV-S19`).
pub fn render_buildkit_dockerfile(plan: &EnvLayerStackPlan) -> String {
    let mut lines = vec![
        "# syntax=docker/dockerfile:1.7".to_string(),
        format!("# openma_top_layer_key={}", plan.top_layer_key),
        String::new(),
    ];
    for node in &plan.layers {
        if let Some(ref stage) = node.buildkit_stage {
            lines.push(stage.clone());
            lines.push(String::new());
        }
    }
    lines.join("\n")
}

/// Extracts GitHub repository overlay inputs from `session.config.resources[]` (`type == "github_repository"`).
pub fn extract_github_repo_layers_from_session_config(
    session_config: &serde_json::Value,
) -> Vec<GithubRepoLayerInput> {
    let Some(resources) = session_config.get("resources").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in resources {
        let rtype = item
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if rtype != "github_repository" {
            continue;
        }
        let Some(url) = item
            .get("url")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let requested_ref = item
            .get("requested_ref")
            .or_else(|| item.get("ref"))
            .or_else(|| {
                item.get("checkout")
                    .and_then(|c| c.get("name").or_else(|| c.get("sha")))
            })
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let resolved_commit_sha = item
            .get("resolved_commit_sha")
            .or_else(|| item.get("commit_sha"))
            .or_else(|| item.get("checkout").and_then(|c| c.get("sha")))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| requested_ref.clone())
            .unwrap_or_else(|| "HEAD".to_string());
        let mount_path = item
            .get("mount_path")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("repo")
            .to_string();
        let is_private = item
            .get("is_private")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        out.push(GithubRepoLayerInput {
            url: url.to_string(),
            resolved_commit_sha,
            requested_ref,
            mount_path,
            is_private,
        });
    }
    out
}

/// Zero-dependency RFC-6234 SHA-256 raw 32-byte digest (100% `#![forbid(unsafe_code)]`, `wasm32`-clean).
pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, word) in w.iter_mut().take(16).enumerate() {
            let j = i * 4;
            *word = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// Zero-dependency RFC-6234 SHA-256 hex digest (100% `#![forbid(unsafe_code)]`, `wasm32`-clean).
pub fn sha256_hex(data: &[u8]) -> String {
    let bytes = sha256_bytes(data);
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_rfc6234_known_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn buildkit_first_stacks_base_packages_and_github_layers_with_snapshot_fallback() {
        let req = EnvLayerPlanRequest {
            workspace_id: "ws_alpha".into(),
            provider: "docker-buildkit".into(),
            base_image: "ubuntu:24.04".into(),
            image_alias: Some("default".into()),
            arch: Some("linux/arm64".into()),
            strategy: EnvPrepStrategy::BuildKitFirst,
            sandbox_native_available: false,
            buildkit_available: true,
            packages: EnvPackagesSpec {
                apt: vec!["git".into(), "ripgrep".into()],
                pip: vec!["pytest".into()],
                ..Default::default()
            },
            pip_index_url: None,
            acp_install: None,
            github_repos: vec![GithubRepoLayerInput {
                url: "https://x-access-token:ghp_SUPERSECRET@github.com/openma-ai/open-managed-agents.git".into(),
                resolved_commit_sha: "29ce6992abcdef1234567890".into(),
                requested_ref: Some("v2".into()),
                mount_path: "repo".into(),
                is_private: true,
            }],
            setup_version: None,
        };

        let plan = plan_environment_layer_stack(&req).expect("plan ok");
        assert_eq!(plan.effective_backend, EnvPrepBackend::BuildKit);
        assert!(!plan.skip_layer_cache);
        assert_eq!(plan.layers.len(), 3);
        assert_eq!(plan.layers[0].kind, EnvLayerKind::BaseImage);
        assert_eq!(plan.layers[1].kind, EnvLayerKind::EnvPackages);
        assert_eq!(plan.layers[2].kind, EnvLayerKind::GithubRepoOverlay);
        assert_eq!(
            plan.layers[1].parent_layer_key.as_deref(),
            Some(plan.layers[0].layer_key.as_str())
        );
        assert_eq!(
            plan.layers[2].parent_layer_key.as_deref(),
            Some(plan.layers[1].layer_key.as_str())
        );
        assert_eq!(plan.top_layer_key, plan.layers[2].layer_key);
        // Secret token MUST NEVER leak into descriptor, layer_key, or BuildKit stage!
        let serialized = serde_json::to_string(&plan).unwrap();
        assert!(!serialized.contains("ghp_SUPERSECRET"));
        assert!(plan.layers[2].requires_secret_scrub);
        assert!(
            plan.layers[2]
                .buildkit_stage
                .as_deref()
                .unwrap()
                .contains("--mount=type=secret,id=gh_token")
        );

        // Fallback to Snapshot when BuildKit is unavailable
        let mut no_bk = req.clone();
        no_bk.buildkit_available = false;
        let fallback = plan_environment_layer_stack(&no_bk).expect("fallback plan ok");
        assert_eq!(fallback.effective_backend, EnvPrepBackend::Snapshot);
        assert!(!fallback.skip_layer_cache);
        // Content-addressed keys stay 100% identical across BuildKit vs Snapshot backends!
        assert_eq!(fallback.top_layer_key, plan.top_layer_key);

        // Tenant isolation: different workspace MUST get a distinct GitHub overlay layer_key!
        let mut other_ws = req.clone();
        other_ws.workspace_id = "ws_beta".into();
        let beta = plan_environment_layer_stack(&other_ws).expect("beta plan ok");
        assert_eq!(beta.layers[0].layer_key, plan.layers[0].layer_key); // shared base image
        assert_ne!(beta.layers[2].layer_key, plan.layers[2].layer_key); // tenant-isolated repo layer

        // DirectLiveSetup explicitly skips layer cache
        let mut direct = req;
        direct.strategy = EnvPrepStrategy::DirectLiveSetup;
        let direct_plan = plan_environment_layer_stack(&direct).expect("direct plan ok");
        assert_eq!(direct_plan.effective_backend, EnvPrepBackend::DirectLive);
        assert!(direct_plan.skip_layer_cache);
    }

    #[test]
    fn rejects_mount_path_traversal_and_unsafe_commit_sha() {
        assert!(normalize_mount_path("../escape").is_err());
        assert!(normalize_mount_path("/etc/passwd").is_err());
        assert!(validate_commit_sha("abc; rm -rf /").is_err());
    }

    #[test]
    fn environment_build_transition_enforces_inv_s19_secret_scrub_and_invalidation() {
        let mut build = EnvironmentBuildRecord {
            id: "envb_1".into(),
            record_type: "environment_build".into(),
            workspace_id: "ws_1".into(),
            environment_id: "env_1".into(),
            parent_build_id: None,
            strategy: EnvPrepStrategy::BuildKitFirst,
            backend: EnvPrepBackend::BuildKit,
            status: EnvironmentBuildStatus::Building,
            top_layer_key: "l2_abc".into(),
            parent_layer_key: Some("l1_def".into()),
            skip_layer_cache: false,
            layers: Vec::new(),
            github_repos: Vec::new(),
            artifact_ref: None,
            secrets_scrubbed: false,
            build_epoch: 1,
            cache_hits: 0,
            error_message: None,
            metadata: serde_json::json!({}),
            created_at_ms: 100,
            updated_at_ms: 100,
            completed_at_ms: None,
            archived_at_ms: None,
        };

        // INV-S19: Ready without secrets_scrubbed MUST fail
        assert!(
            apply_environment_build_transition(
                &mut build,
                EnvironmentBuildStatus::Ready,
                Some("oci://registry/layer@sha256:1234".into()),
                Some(false),
                None,
                200,
            )
            .is_err()
        );
        // INV-S19: Ready without artifact_ref MUST fail
        assert!(
            apply_environment_build_transition(
                &mut build,
                EnvironmentBuildStatus::Ready,
                None,
                Some(true),
                None,
                200,
            )
            .is_err()
        );
        // Valid Ready transition succeeds
        apply_environment_build_transition(
            &mut build,
            EnvironmentBuildStatus::Ready,
            Some("oci://registry/layer@sha256:1234".into()),
            Some(true),
            None,
            200,
        )
        .unwrap();
        assert_eq!(build.status, EnvironmentBuildStatus::Ready);
        assert!(build.secrets_scrubbed);

        // Invalidate (`gone`) clears artifact_ref and secrets_scrubbed
        apply_environment_build_transition(
            &mut build,
            EnvironmentBuildStatus::Gone,
            None,
            None,
            None,
            300,
        )
        .unwrap();
        assert_eq!(build.status, EnvironmentBuildStatus::Gone);
        assert!(build.artifact_ref.is_none());
        assert!(!build.secrets_scrubbed);

        // Archived is absorbing
        apply_environment_build_transition(
            &mut build,
            EnvironmentBuildStatus::Archived,
            None,
            None,
            None,
            400,
        )
        .unwrap();
        assert!(
            apply_environment_build_transition(
                &mut build,
                EnvironmentBuildStatus::Building,
                None,
                None,
                None,
                500,
            )
            .is_err()
        );
    }

    #[test]
    fn renders_secret_safe_buildkit_dockerfile_and_extracts_session_github_resources() {
        let session_cfg = serde_json::json!({
            "environment_id": "env_1",
            "resources": [
                {
                    "id": "res_1",
                    "type": "github_repository",
                    "url": "https://user:ghp_TOPSECRET@github.com/openma-ai/open-managed-agents.git",
                    "resolved_commit_sha": "53be061e",
                    "mount_path": "repo",
                    "is_private": true
                },
                {
                    "id": "res_2",
                    "type": "file",
                    "file_id": "file_1"
                }
            ]
        });
        let repos = extract_github_repo_layers_from_session_config(&session_cfg);
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].resolved_commit_sha, "53be061e");
        assert_eq!(repos[0].mount_path, "repo");

        let plan = plan_environment_layer_stack(&EnvLayerPlanRequest {
            workspace_id: "ws_df".into(),
            provider: "buildkit".into(),
            base_image: "ubuntu:24.04".into(),
            image_alias: None,
            arch: None,
            strategy: EnvPrepStrategy::BuildKitFirst,
            sandbox_native_available: false,
            buildkit_available: true,
            packages: EnvPackagesSpec {
                apt: vec!["git".into()],
                ..Default::default()
            },
            pip_index_url: None,
            acp_install: None,
            github_repos: repos,
            setup_version: None,
        })
        .unwrap();
        let df = render_buildkit_dockerfile(&plan);
        assert!(df.starts_with("# syntax=docker/dockerfile:1.7"));
        assert!(df.contains("FROM ubuntu:24.04 AS l0_"));
        assert!(df.contains("--mount=type=secret,id=gh_token"));
        assert!(!df.contains("ghp_TOPSECRET"));
    }

    #[test]
    fn sandbox_native_first_and_buildkit_fallback_matrix_and_declarative_recipe() {
        // Complete truth table matching INV_EBC_STRATEGY_RESPECTED:
        assert_eq!(
            EnvPrepStrategy::SandboxNativeFirst.resolve_backend_with_caps(true, true),
            EnvPrepBackend::SandboxNative
        );
        assert_eq!(
            EnvPrepStrategy::SandboxNativeFirst.resolve_backend_with_caps(true, false),
            EnvPrepBackend::SandboxNative
        );
        assert_eq!(
            EnvPrepStrategy::SandboxNativeFirst.resolve_backend_with_caps(false, true),
            EnvPrepBackend::BuildKit
        );
        assert_eq!(
            EnvPrepStrategy::SandboxNativeFirst.resolve_backend_with_caps(false, false),
            EnvPrepBackend::Snapshot
        );
        assert_eq!(
            EnvPrepStrategy::BuildKitFirst.resolve_backend_with_caps(true, true),
            EnvPrepBackend::BuildKit
        );
        assert_eq!(
            EnvPrepStrategy::BuildKitFirst.resolve_backend_with_caps(true, false),
            EnvPrepBackend::SandboxNative
        );
        assert_eq!(
            EnvPrepStrategy::BuildKitFirst.resolve_backend_with_caps(false, true),
            EnvPrepBackend::BuildKit
        );
        assert_eq!(
            EnvPrepStrategy::BuildKitFirst.resolve_backend_with_caps(false, false),
            EnvPrepBackend::Snapshot
        );
        assert_eq!(
            EnvPrepStrategy::SnapshotFirst.resolve_backend_with_caps(true, true),
            EnvPrepBackend::Snapshot
        );
        assert_eq!(
            EnvPrepStrategy::DirectLiveSetup.resolve_backend_with_caps(true, true),
            EnvPrepBackend::DirectLive
        );

        let plan = plan_environment_layer_stack(&EnvLayerPlanRequest {
            workspace_id: "ws_native".into(),
            provider: "e2b".into(),
            base_image: "node:24-bookworm-slim".into(),
            image_alias: None,
            arch: None,
            strategy: EnvPrepStrategy::SandboxNativeFirst,
            sandbox_native_available: true,
            buildkit_available: false,
            packages: EnvPackagesSpec {
                apt: vec!["ripgrep".into()],
                pip: vec!["pytest".into()],
                ..Default::default()
            },
            pip_index_url: None,
            acp_install: None,
            github_repos: vec![GithubRepoLayerInput {
                url: "https://x:ghp_SECRET@github.com/openma-ai/open-managed-agents".into(),
                resolved_commit_sha: "31694de2".into(),
                requested_ref: Some("v2".into()),
                mount_path: "repo".into(),
                is_private: true,
            }],
            setup_version: None,
        })
        .unwrap();
        assert_eq!(plan.effective_backend, EnvPrepBackend::SandboxNative);
        assert!(plan.sandbox_native_available);
        let recipe = render_sandbox_native_recipe(&plan);
        assert_eq!(recipe["base_image"], "node:24-bookworm-slim");
        assert_eq!(recipe["effective_backend"], "sandbox_native");
        assert_eq!(recipe["steps"].as_array().unwrap().len(), 3); // apt, pip, github_repo_overlay
        assert!(!recipe.to_string().contains("ghp_SECRET"));
    }
}
