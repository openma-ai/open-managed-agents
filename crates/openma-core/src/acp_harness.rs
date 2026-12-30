//! Pure Sans-I/O ACP Sandbox Harness Registry, Secret-Safe Install Planner,
//! Compaction-Window Recovery Builder, and Meta-Shield `OpaquePolicy` (`INV-S33`, `INV-L33`).
//!
//! 100% `#![forbid(unsafe_code)]`, zero I/O, `wasm32-unknown-unknown`-clean:
//! - Offline pinned ACP registry (`claude-acp@0.94.0`, `codex-acp@1.8.0`, `pi-acp@0.1.9` + exact
//!   `pi_version`, `pi-acp@0.1.8`) — rejects floating `latest` references loudly.
//! - Secret-safe environment scrubber (`INV_AHR_ZERO_SECRET_BAKE`) stripping provider API keys
//!   before launcher/layer baking.
//! - Deterministic `OpaquePolicy` Meta-Shield evaluator (`ReadOnly` always denies mutations).
//! - Canonical compaction-window context recovery builder for fresh/restarted ACP children.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::env_layers::EnvAcpInstallSpec;
use crate::generated::acp_harness_runner_v1 as ahr;
use crate::pomdp::{OpaquePolicy, ShieldLevel};
use crate::protocol::SessionEventRecord;

/// Pi SDK npm package loaded as a peer dependency by `@openma/pi-acp@0.1.9`.
pub const PI_CODING_AGENT_PACKAGE: &str = "@earendil-works/pi-coding-agent";
/// Supported Pi SDK range declared by `@openma/pi-acp@0.1.9`.
pub const PI_CODING_AGENT_SUPPORTED_RANGE: &str = ">=1.3.0 <2";
/// Certified Pi SDK version used when `pi-acp@0.1.9` omits `pi_version`.
pub const DEFAULT_PI_CODING_AGENT_VERSION: &str = "1.5.2";
/// Pinned `@openma/pi-acp` adapter release accepting selectable `pi_version`.
pub const PI_ACP_ADAPTER_VERSION: &str = "0.1.9";

/// Provider credential environment variable names that MUST NEVER be baked into installed
/// ACP launchers, BuildKit/Snapshot image layers, or MCP receipt files (`INV_AHR_ZERO_SECRET_BAKE`).
pub const ACP_PROVIDER_SECRET_ENV_KEYS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "DEEPSEEK_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "MINIMAX_API_KEY",
    "OPENAI_API_KEY",
    "OPENMA_API_KEY",
    "OPENROUTER_API_KEY",
    "XAI_API_KEY",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PinnedAcpRegistryEntry {
    pub id: String,
    pub name: String,
    /// Adapter version from the pinned catalog (e.g. `0.94.0` or `0.1.9`).
    pub version: String,
    /// Canonical installed version (`version` or `<version>+pi-<pi_version>`).
    pub install_version: String,
    /// Exact pinned npm specifier (`name@version`).
    pub package: String,
    pub node_major: u32,
    #[serde(default)]
    pub peer_packages: Vec<String>,
    #[serde(default)]
    pub args: Vec<String>,
    pub description: String,
    pub repository: String,
}

impl PinnedAcpRegistryEntry {
    pub fn to_env_acp_install_spec(&self) -> EnvAcpInstallSpec {
        EnvAcpInstallSpec {
            package: self.package.clone(),
            version: self.install_version.clone(),
            node_major: self.node_major,
            peer_packages: self.peer_packages.clone(),
        }
    }
}

/// Returns the canonical offline pinned ACP registry catalog (v1 parity).
pub fn pinned_acp_registry_catalog() -> Vec<PinnedAcpRegistryEntry> {
    vec![
        PinnedAcpRegistryEntry {
            id: "claude-acp".to_string(),
            name: "Claude Agent".to_string(),
            version: "0.94.0".to_string(),
            install_version: "0.94.0".to_string(),
            package: "@agentclientprotocol/claude-agent-acp@0.94.0".to_string(),
            node_major: 20,
            peer_packages: Vec::new(),
            args: Vec::new(),
            description: "ACP wrapper for Anthropic's Claude Code".to_string(),
            repository: "https://github.com/agentclientprotocol/claude-agent-acp".to_string(),
        },
        PinnedAcpRegistryEntry {
            id: "codex-acp".to_string(),
            name: "Codex CLI".to_string(),
            version: "1.8.0".to_string(),
            install_version: "1.8.0".to_string(),
            package: "@agentclientprotocol/codex-acp@1.8.0".to_string(),
            node_major: 20,
            peer_packages: Vec::new(),
            args: Vec::new(),
            description: "ACP adapter for OpenAI's Codex CLI".to_string(),
            repository: "https://github.com/agentclientprotocol/codex-acp".to_string(),
        },
        PinnedAcpRegistryEntry {
            id: "pi-acp".to_string(),
            name: "pi (OpenMA ACP)".to_string(),
            version: PI_ACP_ADAPTER_VERSION.to_string(),
            install_version: format!("{PI_ACP_ADAPTER_VERSION}+pi-{DEFAULT_PI_CODING_AGENT_VERSION}"),
            package: format!("@openma/pi-acp@{PI_ACP_ADAPTER_VERSION}"),
            node_major: 20,
            peer_packages: vec![format!(
                "{PI_CODING_AGENT_PACKAGE}@{DEFAULT_PI_CODING_AGENT_VERSION}"
            )],
            args: Vec::new(),
            description: "ACP adapter for the pi coding agent (selectable Pi SDK peer)".to_string(),
            repository: "https://github.com/openma-ai/pi-acp".to_string(),
        },
        PinnedAcpRegistryEntry {
            id: "pi-acp".to_string(),
            name: "pi (OpenMA ACP legacy)".to_string(),
            version: "0.1.8".to_string(),
            install_version: "0.1.8".to_string(),
            package: "@openma/pi-acp@0.1.8".to_string(),
            node_major: 20,
            peer_packages: Vec::new(),
            args: Vec::new(),
            description: "Legacy ACP adapter for the pi coding agent (bundled Pi SDK)".to_string(),
            repository: "https://github.com/openma-ai/pi-acp".to_string(),
        },
    ]
}

/// Canonical `id@version` labels of all pinned registry entries.
pub fn pinned_acp_registry_refs() -> Vec<String> {
    pinned_acp_registry_catalog()
        .into_iter()
        .map(|e| format!("{}@{}", e.id, e.version))
        .collect()
}

/// Validates an exact Pi SDK semver against `@openma/pi-acp@0.1.9`'s range (`>=1.3.0 <2`).
/// Rejects ranges, prereleases, tags, and versions outside `>=1.3.0 <2` loudly with zero fallback.
pub fn validate_pi_version(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err(format!(
            "Pi version `{raw}` must be an exact semver version (e.g. `{DEFAULT_PI_CODING_AGENT_VERSION}`); supported range: {PI_CODING_AGENT_SUPPORTED_RANGE}"
        ));
    }
    if parts.iter().any(|p| p.len() > 1 && p.starts_with('0')) {
        return Err(format!("Pi version `{raw}` cannot contain leading zeros"));
    }
    let major: u64 = parts[0]
        .parse()
        .map_err(|_| format!("invalid Pi major version in `{raw}`"))?;
    let minor: u64 = parts[1]
        .parse()
        .map_err(|_| format!("invalid Pi minor version in `{raw}`"))?;
    let _patch: u64 = parts[2]
        .parse()
        .map_err(|_| format!("invalid Pi patch version in `{raw}`"))?;
    if major != 1 || minor < 3 {
        return Err(format!(
            "Pi version `{trimmed}` is outside supported range {PI_CODING_AGENT_SUPPORTED_RANGE} for {PI_CODING_AGENT_PACKAGE}"
        ));
    }
    Ok(trimmed.to_string())
}

/// Resolves an offline pinned ACP registry reference (`<id>@<version>`), rejecting floating
/// or unknown references fail-closed.
pub fn resolve_pinned_acp_registry_agent(
    reference: &str,
    pi_version: Option<&str>,
) -> Result<PinnedAcpRegistryEntry, String> {
    let trimmed = reference.trim();
    let Some((id, ver)) = trimmed.split_once('@') else {
        return Err(format!(
            "ACP registry reference `{reference}` must pin an exact version (`<id>@<version>`); pinned agents: {}",
            pinned_acp_registry_refs().join(", ")
        ));
    };
    if id.is_empty() || ver.is_empty() || ver.eq_ignore_ascii_case("latest") {
        return Err(format!(
            "ACP registry reference `{reference}` cannot float to latest; pinned agents: {}",
            pinned_acp_registry_refs().join(", ")
        ));
    }

    let catalog = pinned_acp_registry_catalog();
    let Some(mut entry) = catalog.into_iter().find(|e| e.id == id && e.version == ver) else {
        return Err(format!(
            "Unknown or unpinned ACP registry agent `{trimmed}`; pinned agents: {}",
            pinned_acp_registry_refs().join(", ")
        ));
    };

    if let Some(raw_pi) = pi_version {
        if entry.id != "pi-acp" || entry.version != PI_ACP_ADAPTER_VERSION {
            return Err(format!(
                "`pi_version` is only supported for `pi-acp@{PI_ACP_ADAPTER_VERSION}`, got `{trimmed}`"
            ));
        }
        let valid_pi = validate_pi_version(raw_pi)?;
        entry.install_version = format!("{}+pi-{valid_pi}", entry.version);
        entry.peer_packages = vec![format!("{PI_CODING_AGENT_PACKAGE}@{valid_pi}")];
    }

    Ok(entry)
}

/// Deterministic launcher script path for an installed pinned ACP harness inside a sandbox `$HOME`.
pub fn acp_installed_launcher_path(
    home: &str,
    id: &str,
    install_version: &str,
) -> Result<String, String> {
    if !home.starts_with('/') || id.is_empty() || install_version.is_empty() {
        return Err("invalid ACP launcher path components".to_string());
    }
    for part in [home, id, install_version] {
        if part.contains("..")
            || part
                .chars()
                .any(|c| matches!(c, '"' | '\'' | '$' | '`' | '\\') || c.is_whitespace())
        {
            return Err("invalid shell character or traversal in ACP launcher path".to_string());
        }
    }
    let clean_home = home.trim_end_matches('/');
    Ok(format!(
        "{clean_home}/.oma/installed-agent/{id}/{install_version}/acp-launch.sh"
    ))
}

/// Extracts and validates an `EnvAcpInstallSpec` from either:
/// - explicit `acp_install` object (`{ package, version, node_major, peer_packages }`), or
/// - pinned registry config at `acp.agent.registry` / `_oma.acp.agent.registry` / `config.acp.agent.registry`
///   (+ optional `pi_version`).
pub fn resolve_environment_acp_install(
    config: &Value,
) -> Result<Option<EnvAcpInstallSpec>, String> {
    if let Some(direct) = config.get("acp_install").filter(|v| !v.is_null()) {
        let spec: EnvAcpInstallSpec = serde_json::from_value(direct.clone())
            .map_err(|e| format!("invalid `acp_install` spec: {e}"))?;
        if spec.package.trim().is_empty() || spec.version.trim().is_empty() {
            return Err("`acp_install.package` and `acp_install.version` cannot be empty".to_string());
        }
        return Ok(Some(spec));
    }

    let agent_obj = config
        .pointer("/_oma/acp/agent")
        .or_else(|| config.pointer("/acp/agent"))
        .or_else(|| config.pointer("/config/acp/agent"))
        .or_else(|| config.pointer("/_oma/acp"))
        .or_else(|| config.pointer("/acp"));

    let Some(agent_obj) = agent_obj.filter(|v| v.is_object()) else {
        return Ok(None);
    };
    let registry = agent_obj
        .get("registry")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let pi_version = agent_obj
        .get("pi_version")
        .or_else(|| agent_obj.get("piVersion"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match (registry, pi_version) {
        (Some(reg), pv) => {
            let entry = resolve_pinned_acp_registry_agent(reg, pv)?;
            Ok(Some(entry.to_env_acp_install_spec()))
        }
        (None, Some(_)) => Err(
            "`pi_version` requires a pinned `pi-acp@0.1.9` `registry` reference, not an explicit command"
                .to_string(),
        ),
        (None, None) => Ok(None),
    }
}

/// Returns true if `key` is a known provider credential environment variable (`INV_AHR_ZERO_SECRET_BAKE`).
pub fn is_provider_secret_env_key(key: &str) -> bool {
    let upper = key.trim().to_ascii_uppercase();
    ACP_PROVIDER_SECRET_ENV_KEYS
        .iter()
        .any(|k| *k == upper)
        || upper.ends_with("_API_KEY")
        || upper.ends_with("_AUTH_TOKEN")
        || upper.ends_with("_SECRET_KEY")
}

/// Strips all provider secret keys from an install-time or launcher-time environment map.
pub fn strip_provider_secret_env(env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    env.iter()
        .filter(|(k, _)| !is_provider_secret_env_key(k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

/// Fails closed if any provider secret key would be baked into an installed launcher or image layer.
pub fn validate_no_secret_keys_in_launcher_env(
    env: &BTreeMap<String, String>,
) -> Result<(), String> {
    for k in env.keys() {
        if is_provider_secret_env_key(k) {
            return Err(format!(
                "INV_AHR_ZERO_SECRET_BAKE: provider secret env key `{k}` must never be baked into an ACP launcher"
            ));
        }
    }
    Ok(())
}

/// Extracts the Pi SDK version reported by `@openma/pi-acp@0.1.9` inside ACP `initialize` `agentCapabilities`.
pub fn extract_reported_pi_version(agent_capabilities: &Value) -> Option<String> {
    agent_capabilities
        .pointer("/_meta/pi/piVersion")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcpPermissionPolicy {
    /// Meta-Shield governs permissions: Standard allows routine workspace tools, ReadOnly denies all mutations.
    #[default]
    ShieldDefault,
    /// Auto-approves non-blocked tools while STILL obeying `ShieldLevel::ReadOnly` fail-closed.
    AutoApproveWithinShield,
    /// Denies every mutating (`edit`, `delete`, `execute`) permission request regardless of shield level.
    DenyAllMutations,
}

impl AcpPermissionPolicy {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto_approve" | "auto" | "allow" | "auto_approve_within_shield" => {
                Self::AutoApproveWithinShield
            }
            "deny_mutations" | "deny_all_mutations" | "read_only" | "strict" => {
                Self::DenyAllMutations
            }
            _ => Self::ShieldDefault,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum AcpHarnessLaunchMode {
    PinnedRegistry {
        registry_ref: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pi_version: Option<String>,
        resolved: PinnedAcpRegistryEntry,
    },
    ExplicitCommand {
        id: String,
        command: String,
        #[serde(default)]
        args: Vec<String>,
    },
}

impl AcpHarnessLaunchMode {
    pub fn adapter_id(&self) -> &str {
        match self {
            Self::PinnedRegistry { resolved, .. } => &resolved.id,
            Self::ExplicitCommand { id, .. } => id,
        }
    }

    pub fn expected_pi_version(&self) -> Option<&str> {
        match self {
            Self::PinnedRegistry {
                pi_version,
                resolved,
                ..
            } if resolved.id == "pi-acp" && resolved.version == PI_ACP_ADAPTER_VERSION => {
                pi_version
                    .as_deref()
                    .or(Some(DEFAULT_PI_CODING_AGENT_VERSION))
            }
            _ => None,
        }
    }
}

/// Complete validated ACP Sandbox Harness execution specification for an `OpaquePolicy` agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpHarnessSpec {
    pub launch: AcpHarnessLaunchMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub permission_policy: AcpPermissionPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_prompt: Option<String>,
}

/// Returns true when an agent's `harness` name selects the external ACP Sandbox Harness runtime.
pub fn is_acp_harness_name(harness: &str) -> bool {
    let norm = harness.trim().to_ascii_lowercase();
    matches!(
        norm.as_str(),
        "acp"
            | "acp-sandbox"
            | "claude-acp"
            | "claude-code"
            | "codex-acp"
            | "pi-acp"
            | "mcode-acp"
    ) || norm.starts_with("acp:")
        || norm.starts_with("claude-acp@")
        || norm.starts_with("codex-acp@")
        || norm.starts_with("pi-acp@")
}

/// Parses and validates an `AcpHarnessSpec` from `(agent.harness, agent.spec, session.config)`.
/// Returns `Ok(None)` when the agent uses the native POMDP white-box harness.
pub fn parse_acp_harness_spec(
    agent_harness: &str,
    agent_spec: &Value,
    session_config: &Value,
) -> Result<Option<AcpHarnessSpec>, String> {
    let acp_obj = session_config
        .get("acp")
        .or_else(|| agent_spec.get("acp"))
        .or_else(|| agent_spec.pointer("/_oma/acp"));

    let wants_acp = is_acp_harness_name(agent_harness) || acp_obj.is_some();
    if !wants_acp {
        return Ok(None);
    }

    let agent_node = acp_obj
        .and_then(|v| v.get("agent"))
        .or(acp_obj)
        .filter(|v| v.is_object());

    let permission_policy = acp_obj
        .and_then(|v| v.get("permission_policy").or_else(|| v.get("permissionPolicy")))
        .and_then(Value::as_str)
        .map(AcpPermissionPolicy::parse)
        .unwrap_or_default();

    let platform_prompt = agent_spec
        .get("system")
        .or_else(|| agent_spec.get("system_prompt"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let cwd = agent_node
        .and_then(|v| v.get("cwd"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut env = BTreeMap::new();
    if let Some(env_obj) = agent_node.and_then(|v| v.get("env")).and_then(Value::as_object) {
        for (k, v) in env_obj {
            if let Some(s) = v.as_str() {
                env.insert(k.clone(), s.to_string());
            }
        }
    }
    validate_no_secret_keys_in_launcher_env(&env)?;

    // Mode A: explicit command + args (e.g. pre-installed container binary or test harness)
    if let Some(cmd) = agent_node
        .and_then(|v| v.get("command"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if agent_node
            .and_then(|v| v.get("pi_version").or_else(|| v.get("piVersion")))
            .is_some()
        {
            return Err(
                "`pi_version` requires a pinned `pi-acp@0.1.9` `registry` reference, not an explicit command"
                    .to_string(),
            );
        }
        let id = agent_node
            .and_then(|v| v.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("custom-acp")
            .to_string();
        let args = agent_node
            .and_then(|v| v.get("args"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        return Ok(Some(AcpHarnessSpec {
            launch: AcpHarnessLaunchMode::ExplicitCommand {
                id,
                command: cmd.to_string(),
                args,
            },
            cwd,
            env,
            permission_policy,
            platform_prompt,
        }));
    }

    // Mode B: pinned registry reference (`claude-acp@0.94.0`, `codex-acp@1.8.0`, `pi-acp@0.1.9`)
    let raw_registry = agent_node
        .and_then(|v| v.get("registry"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            let trimmed = agent_harness.trim();
            if let Some(rest) = trimmed.strip_prefix("acp:") {
                Some(rest.to_string())
            } else if trimmed.contains('@') {
                Some(trimmed.to_string())
            } else {
                None
            }
        });

    let Some(registry_ref) = raw_registry else {
        return Err(format!(
            "ACP harness `{agent_harness}` requires either `acp.agent.registry` (pinned: {}) or explicit `acp.agent.command`",
            pinned_acp_registry_refs().join(", ")
        ));
    };

    let pi_version = agent_node
        .and_then(|v| v.get("pi_version").or_else(|| v.get("piVersion")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let resolved = resolve_pinned_acp_registry_agent(&registry_ref, pi_version.as_deref())?;
    Ok(Some(AcpHarnessSpec {
        launch: AcpHarnessLaunchMode::PinnedRegistry {
            registry_ref,
            pi_version,
            resolved,
        },
        cwd,
        env,
        permission_policy,
        platform_prompt,
    }))
}

/// Pure Ring 1 `OpaquePolicy` adapter representing a hosted external ACP Sandbox Harness
/// governed by the deterministic Meta-Shield.
#[derive(Debug, Clone)]
pub struct AcpOpaquePolicy {
    policy_id: String,
    shield_bounds: ShieldLevel,
}

impl AcpOpaquePolicy {
    pub fn from_spec(spec: &AcpHarnessSpec, shield_bounds: ShieldLevel) -> Self {
        Self {
            policy_id: format!("acp-harness:{}", spec.launch.adapter_id()),
            shield_bounds,
        }
    }
}

impl OpaquePolicy for AcpOpaquePolicy {
    fn id(&self) -> &str {
        &self.policy_id
    }

    fn declared_shield_bounds(&self) -> ShieldLevel {
        self.shield_bounds
    }
}

/// Classifies whether an ACP tool permission request represents a workspace/external mutation.
pub fn classify_acp_tool_mutating(tool_name: &str, tool_kind: Option<&str>) -> bool {
    if let Some(kind) = tool_kind {
        match kind.trim().to_ascii_lowercase().as_str() {
            "edit" | "delete" | "execute" | "write" => return true,
            "read" | "search" | "think" => return false,
            _ => {}
        }
    }
    let lower = tool_name.trim().to_ascii_lowercase();
    !(lower.contains("read")
        || lower.contains("list")
        || lower.contains("search")
        || lower.contains("grep")
        || lower.contains("glob")
        || lower.contains("find")
        || lower == "cat"
        || lower == "ls")
}

/// Evaluates an ACP child's `session/request_permission` strictly under OpenMA's Meta-Shield
/// (`INV_AHR_SHIELD_MEDIATES_PERMISSION`).
pub fn evaluate_acp_permission_under_shield(
    shield_level: ShieldLevel,
    policy: AcpPermissionPolicy,
    tool_name: &str,
    tool_kind: Option<&str>,
) -> (ahr::ShieldPolicyOutcome, &'static str) {
    let mutating = classify_acp_tool_mutating(tool_name, tool_kind);
    if shield_level == ShieldLevel::ReadOnly && mutating {
        return (
            ahr::ShieldPolicyOutcome::DenyAction,
            "denied_by_readonly_meta_shield",
        );
    }
    if policy == AcpPermissionPolicy::DenyAllMutations && mutating {
        return (
            ahr::ShieldPolicyOutcome::DenyAction,
            "denied_by_mutation_policy",
        );
    }
    (
        ahr::ShieldPolicyOutcome::AllowAction,
        "allowed_by_meta_shield",
    )
}

/// Sanitizes an identifier into a safe single path segment for `.oma/` workspace state paths.
pub fn sanitize_acp_path_segment(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "default".to_string()
    } else {
        cleaned
    }
}

/// Workspace-relative checkpoint path for persisting native ACP `sessionId` across turns/restarts.
pub fn acp_native_checkpoint_rel_path(session_id: &str, adapter_id: &str) -> String {
    format!(
        ".oma/harness-state/acp/{}/{}/v1/acp-session.json",
        sanitize_acp_path_segment(session_id),
        sanitize_acp_path_segment(adapter_id),
    )
}

/// Workspace-relative read-only session-scoped MCP receipt file path (v1 PR #706 parity).
pub fn acp_mcp_receipt_rel_path(session_id: &str) -> String {
    format!(
        ".oma/mcp-receipts/{}.json",
        sanitize_acp_path_segment(session_id)
    )
}

/// Reconstructs canonical compaction-window recovery context from durable `session_events`
/// so a freshly spawned ACP child that cannot natively `session/load` recovers prior context
/// without reading pre-compaction history (v1 PR #686 parity, `INV_AHR_RECOVERY_BEFORE_FIRST_PROMPT`).
pub fn build_acp_recovery_context(
    events: &[SessionEventRecord],
    exclude_prompt_seq: u64,
    max_chars: usize,
) -> Option<String> {
    let start_idx = events
        .iter()
        .rposition(|e| e.event_type == "session.compaction")
        .unwrap_or(0);

    let mut lines: Vec<String> = Vec::new();
    for ev in &events[start_idx..] {
        if ev.thread_seq >= exclude_prompt_seq {
            continue;
        }
        match ev.event_type.as_str() {
            "session.compaction" => {
                if let Some(summary) = ev
                    .payload
                    .get("summary")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    lines.push(format!("[Compaction Summary]\n{summary}"));
                }
            }
            "user.message" => {
                if let Some(text) = extract_event_text(&ev.payload) {
                    lines.push(format!("[User] {text}"));
                }
            }
            "agent.message" => {
                if let Some(text) = extract_event_text(&ev.payload) {
                    lines.push(format!("[Assistant] {text}"));
                }
            }
            _ => {}
        }
    }
    if lines.is_empty() {
        return None;
    }
    let mut joined = lines.join("\n\n");
    if max_chars > 0 && joined.len() > max_chars {
        let mut cut = max_chars;
        while cut > 0 && !joined.is_char_boundary(cut) {
            cut -= 1;
        }
        joined.truncate(cut);
        joined.push_str("\n...(truncated)");
    }
    Some(format!(
        "<openma-recovery-context>\n{joined}\n</openma-recovery-context>"
    ))
}

fn extract_event_text(payload: &Value) -> Option<String> {
    if let Some(t) = payload
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(t.to_string());
    }
    if let Some(content) = payload.get("content") {
        if let Some(s) = content
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
        if let Some(t) = content
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(t.to_string());
        }
        if let Some(arr) = content.as_array() {
            let parts: Vec<&str> = arr
                .iter()
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            if !parts.is_empty() {
                return Some(parts.join("\n"));
            }
        }
    }
    None
}

/// Composes the effective prompt text dispatched to an ACP child:
/// prepends `<openma-platform>` (when fresh session has a system prompt) and
/// `<openma-recovery-context>` (when `INV_AHR_RECOVERY_BEFORE_FIRST_PROMPT` applies).
pub fn compose_acp_child_prompt(
    user_prompt: &str,
    platform_prompt: Option<&str>,
    recovery_context: Option<&str>,
) -> String {
    let mut sections: Vec<String> = Vec::new();
    if let Some(plat) = platform_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        sections.push(format!("<openma-platform>\n{plat}\n</openma-platform>"));
    }
    if let Some(rec) = recovery_context.map(str::trim).filter(|s| !s.is_empty()) {
        sections.push(rec.to_string());
    }
    sections.push(user_prompt.to_string());
    sections.join("\n\n")
}

/// Typed representation of a child ACP `session/update` notification projected into OpenMA v2.
#[derive(Debug, Clone, PartialEq)]
pub enum AcpChildUpdateEvent {
    AgentMessageChunk(String),
    AgentThoughtChunk(String),
    ToolCall {
        call_id: String,
        name: String,
        kind: String,
        raw_input: Value,
    },
    ToolCallUpdate {
        call_id: String,
        status: String,
        raw_output: Value,
        text: Option<String>,
    },
    Plan(Value),
    Ignored,
}

/// Pure decoder for inbound ACP `session/update` `params` emitted by an external ACP child process.
pub fn decode_acp_child_update(params: &Value) -> AcpChildUpdateEvent {
    let update = params.get("update").unwrap_or(params);
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("session_update"))
        .and_then(Value::as_str)
        .unwrap_or("");
    match kind {
        "agent_message_chunk" => {
            let text = update
                .pointer("/content/text")
                .or_else(|| update.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if text.is_empty() {
                AcpChildUpdateEvent::Ignored
            } else {
                AcpChildUpdateEvent::AgentMessageChunk(text.to_string())
            }
        }
        "agent_thought_chunk" => {
            let text = update
                .pointer("/content/text")
                .or_else(|| update.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if text.is_empty() {
                AcpChildUpdateEvent::Ignored
            } else {
                AcpChildUpdateEvent::AgentThoughtChunk(text.to_string())
            }
        }
        "tool_call" => {
            let call_id = update
                .get("toolCallId")
                .or_else(|| update.get("tool_call_id"))
                .and_then(Value::as_str)
                .unwrap_or("acp_call")
                .to_string();
            let name = update
                .get("name")
                .or_else(|| update.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let tool_kind = update
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("other")
                .to_string();
            let raw_input = update
                .get("rawInput")
                .or_else(|| update.get("raw_input"))
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            AcpChildUpdateEvent::ToolCall {
                call_id,
                name,
                kind: tool_kind,
                raw_input,
            }
        }
        "tool_call_update" => {
            let call_id = update
                .get("toolCallId")
                .or_else(|| update.get("tool_call_id"))
                .and_then(Value::as_str)
                .unwrap_or("acp_call")
                .to_string();
            let status = update
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("completed")
                .to_string();
            let raw_output = update
                .get("rawOutput")
                .or_else(|| update.get("raw_output"))
                .cloned()
                .unwrap_or(Value::Null);
            let text = update
                .get("content")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    let parts: Vec<&str> = arr
                        .iter()
                        .filter_map(|item| {
                            item.pointer("/content/text")
                                .or_else(|| item.get("text"))
                                .and_then(Value::as_str)
                        })
                        .filter(|s| !s.is_empty())
                        .collect();
                    if parts.is_empty() {
                        None
                    } else {
                        Some(parts.join("\n"))
                    }
                });
            AcpChildUpdateEvent::ToolCallUpdate {
                call_id,
                status,
                raw_output,
                text,
            }
        }
        "plan" => AcpChildUpdateEvent::Plan(update.clone()),
        _ => AcpChildUpdateEvent::Ignored,
    }
}

/// Concrete opaque carrier for online runtime verification against `acp_harness_runner_v1`.
#[derive(Debug, Clone)]
pub struct AcpHarnessStringOpaques;

impl ahr::OpaqueTypes for AcpHarnessStringOpaques {
    type ChildHandleRef = String;
    type AcpSessionRef = String;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env_layers::{EnvLayerPlanRequest, EnvPackagesSpec, EnvPrepStrategy, plan_environment_layer_stack};

    #[test]
    fn pinned_registry_resolves_known_versions_and_rejects_floating_latest() {
        let claude = resolve_pinned_acp_registry_agent("claude-acp@0.94.0", None).unwrap();
        assert_eq!(claude.package, "@agentclientprotocol/claude-agent-acp@0.94.0");
        assert_eq!(claude.node_major, 20);

        let pi = resolve_pinned_acp_registry_agent("pi-acp@0.1.9", Some("1.5.2")).unwrap();
        assert_eq!(pi.install_version, "0.1.9+pi-1.5.2");
        assert_eq!(
            pi.peer_packages,
            vec!["@earendil-works/pi-coding-agent@1.5.2".to_string()]
        );

        // Floating / unpinned / out-of-range rejected loudly
        assert!(resolve_pinned_acp_registry_agent("claude-acp", None).is_err());
        assert!(resolve_pinned_acp_registry_agent("claude-acp@latest", None).is_err());
        assert!(resolve_pinned_acp_registry_agent("pi-acp@0.1.9", Some("2.0.0")).is_err());
        assert!(resolve_pinned_acp_registry_agent("pi-acp@0.1.9", Some("1.2.9")).is_err());
        assert!(resolve_pinned_acp_registry_agent("claude-acp@0.94.0", Some("1.5.2")).is_err());
    }

    #[test]
    fn environment_acp_install_wires_deterministically_into_env_layer_plan() {
        let cfg = serde_json::json!({
            "_oma": {
                "acp": {
                    "agent": {
                        "registry": "pi-acp@0.1.9",
                        "pi_version": "1.5.2"
                    }
                }
            }
        });
        let acp_install = resolve_environment_acp_install(&cfg).unwrap().unwrap();
        assert_eq!(acp_install.package, "@openma/pi-acp@0.1.9");
        assert_eq!(acp_install.version, "0.1.9+pi-1.5.2");

        let plan = plan_environment_layer_stack(&EnvLayerPlanRequest {
            workspace_id: "ws_1".into(),
            provider: "local".into(),
            base_image: "ubuntu:24.04".into(),
            image_alias: None,
            arch: None,
            strategy: EnvPrepStrategy::BuildKitFirst,
            sandbox_native_available: false,
            buildkit_available: true,
            packages: EnvPackagesSpec::default(),
            pip_index_url: None,
            acp_install: Some(acp_install),
            github_repos: Vec::new(),
            setup_version: None,
        })
        .unwrap();
        assert_eq!(plan.layers.len(), 2);
        assert_eq!(plan.layers[1].descriptor["acp_install"]["version"], "0.1.9+pi-1.5.2");
    }

    #[test]
    fn secret_scrubber_rejects_and_strips_provider_api_keys() {
        let mut env = BTreeMap::new();
        env.insert("ANTHROPIC_API_KEY".into(), "sk-ant-secret".into());
        env.insert("NODE_ENV".into(), "production".into());
        assert!(validate_no_secret_keys_in_launcher_env(&env).is_err());
        let clean = strip_provider_secret_env(&env);
        assert!(!clean.contains_key("ANTHROPIC_API_KEY"));
        assert_eq!(clean.get("NODE_ENV").map(String::as_str), Some("production"));
    }

    #[test]
    fn readonly_meta_shield_denies_mutations_even_under_auto_approve() {
        let (verdict, reason) = evaluate_acp_permission_under_shield(
            ShieldLevel::ReadOnly,
            AcpPermissionPolicy::AutoApproveWithinShield,
            "write_file",
            Some("edit"),
        );
        assert_eq!(verdict, ahr::ShieldPolicyOutcome::DenyAction);
        assert_eq!(reason, "denied_by_readonly_meta_shield");

        let (read_verdict, _) = evaluate_acp_permission_under_shield(
            ShieldLevel::ReadOnly,
            AcpPermissionPolicy::ShieldDefault,
            "read_file",
            Some("read"),
        );
        assert_eq!(read_verdict, ahr::ShieldPolicyOutcome::AllowAction);
    }

    #[test]
    fn compaction_recovery_builder_scopes_to_latest_compaction_window() {
        let mk = |seq: u64, et: &str, payload: Value| SessionEventRecord {
            workspace_id: "ws".into(),
            session_id: "sess".into(),
            thread_id: "main".into(),
            thread_seq: seq,
            event_id: format!("ev_{seq}"),
            event_type: et.into(),
            dedupe_key: None,
            payload,
            created_at_ms: seq as i64 * 1000,
        };
        let events = vec![
            mk(1, "user.message", serde_json::json!({ "text": "OLD PRE-COMPACTION" })),
            mk(
                2,
                "session.compaction",
                serde_json::json!({ "summary": "Key decision: use CAS epoch fencing." }),
            ),
            mk(3, "user.message", serde_json::json!({ "text": "Follow-up task" })),
            mk(4, "agent.message", serde_json::json!({ "text": "Done follow-up" })),
            mk(5, "user.message", serde_json::json!({ "text": "Current new prompt" })),
        ];
        let rec = build_acp_recovery_context(&events, 5, 4096).unwrap();
        assert!(!rec.contains("OLD PRE-COMPACTION"));
        assert!(rec.contains("Key decision: use CAS epoch fencing."));
        assert!(rec.contains("Follow-up task"));
        assert!(!rec.contains("Current new prompt"));
    }

    #[test]
    fn acp_harness_runner_ilvm_anti_vacuity_catches_zombie_secret_and_unrecovered_prompt() {
        let mut bad_zombie = ahr::AcpHarnessRunner::<AcpHarnessStringOpaques>::initial();
        bad_zombie.phase = ahr::RunnerPhase::Settled;
        bad_zombie.reaped_rank = 1;
        bad_zombie.child_alive = true;
        bad_zombie.child_handle = Some("pid_99".into());
        assert!(bad_zombie.check_invariants().is_err());

        let mut bad_secret = ahr::AcpHarnessRunner::<AcpHarnessStringOpaques>::initial();
        bad_secret.secret_baked_in_launcher = true;
        assert!(bad_secret.check_invariants().is_err());

        let mut bad_shield = ahr::AcpHarnessRunner::<AcpHarnessStringOpaques>::initial();
        bad_shield.shield_denied = true;
        bad_shield.permission_allowed = true;
        assert!(bad_shield.check_invariants().is_err());
    }
}
