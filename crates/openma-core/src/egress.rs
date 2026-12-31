//! Pure Sans-I/O Sandbox Egress Firewall Policy, Strict Canonical URL Parser,
//! Public IP/CIDR Whitelist, Fail-Closed Enforcement Tiers, Vault-Backed Worker HMAC Auth,
//! and Host-Bound Vault Credential Forwarding (`INV-SEC4`, `INV-L19`, `INV-S34`, `INV-L34`, `INV-SEC7`).
//!
//! Architectural invariants:
//! - `#![forbid(unsafe_code)]`, 100% `wasm32-unknown-unknown`-clean, zero networking sockets or OS I/O!
//! - Strict canonical URL parser (`parse_canonical_egress_url`) rejects backslashes `\`, userinfo `@`,
//!   non-http(s) schemes, and percent-encoded host obfuscations to eliminate parser-differential
//!   SSRF and credential exfiltration.
//! - Implements pure RFC-compliant IPv4/IPv6 literal, obfuscated-IP, and CIDR interval overlap checks
//!   to block SSRF (loopback, RFC1918, CGNAT, cloud metadata `169.254.169.254` / `100.100.100.200`,
//!   IPv6 ULA/LL, IPv4-mapped IPv6, `localhost`, `*.local`, `*.internal`) while allowing validated
//!   public IP/CIDR whitelists when supported by the sandbox runtime.
//! - Enforces honest `SandboxEgressEnforcement` (`Enforced | Advisory | Unsupported`) with default
//!   fail-closed admission (`INV-SEC7`), plus constant-time HMAC-SHA256 Worker <-> Control Plane
//!   request signing & verification backed by Vault DEK envelopes.
//! - Online ILVM verification against `sandbox_egress_gateway_v1` and `worker_vault_channel_v1`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::env_layers::sha256_hex;
use crate::generated::sandbox_egress_gateway_v1 as egr;
use crate::generated::worker_vault_channel_v1 as wvc;
use crate::tunnels::{constant_time_eq, hmac_sha256};

/// Canonical public package manager hosts allowed when `allow_package_managers = true`.
pub const PACKAGE_MANAGER_HOSTS: &[&str] = &[
    "registry.npmjs.org",
    "pypi.org",
    "files.pythonhosted.org",
    "crates.io",
    "static.crates.io",
    "index.crates.io",
    "proxy.golang.org",
    "sum.golang.org",
    "rubygems.org",
    "deb.debian.org",
    "security.debian.org",
    "archive.ubuntu.com",
    "security.ubuntu.com",
    "dl-cdn.alpinelinux.org",
    "github.com",
    "objects.githubusercontent.com",
    "codeload.github.com",
];

pub const WORKER_AUTH_PROTOCOL_HEADER: &str = "x-openma-worker-auth";
pub const WORKER_AUTH_KEY_ID_HEADER: &str = "x-openma-worker-key-id";
pub const WORKER_AUTH_TIMESTAMP_HEADER: &str = "x-openma-worker-timestamp";
pub const WORKER_AUTH_NONCE_HEADER: &str = "x-openma-worker-nonce";
pub const WORKER_AUTH_SIGNATURE_HEADER: &str = "x-openma-worker-signature";
pub const WORKER_AUTH_PROTOCOL_V1: &str = "v1";
pub const DEFAULT_WORKER_AUTH_MAX_SKEW_MS: i64 = 60_000;

/// CMA `environment.config.networking` policy compiled into a deterministic firewall rule set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[derive(Default)]
pub enum EnvironmentNetworkPolicy {
    /// All public internet destinations allowed (private/metadata SSRF still blocked by default!).
    #[default]
    Unrestricted,
    /// Zero outbound network access allowed.
    Offline,
    /// Strict host allowlist + optional public IP/CIDR whitelist + optional package-manager / MCP classes.
    Limited {
        #[serde(default)]
        allowed_hosts: Vec<String>,
        /// Optional validated public IPv4/IPv6 addresses or CIDR blocks (e.g. `"203.0.113.10"`, `"203.0.113.0/24"`).
        /// Used both by the host proxy AND pushed natively into sandboxes that support IP whitelisting
        /// (E2B `allowOut`, Daytona `networkAllowList`, Mabox egress CIDR rules).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        allowed_ips: Vec<String>,
        /// When `true`, strictly requires sandbox-level IP/CIDR whitelist enforcement (fails closed
        /// unless the sandbox reports `supports_ip_whitelist: true` or explicit `WarnAdvisory` override).
        #[serde(default)]
        enforce_ip_whitelist: bool,
        #[serde(default)]
        allow_package_managers: bool,
        #[serde(default)]
        allow_mcp_servers: bool,
    },
}

impl EnvironmentNetworkPolicy {
    /// Strict fallible parser for `environment.config.networking`.
    /// - Missing `networking` field -> `Ok(Self::Unrestricted)` (CMA default).
    /// - Present but malformed JSON, invalid host patterns, or forbidden/private IP/CIDR entries
    ///   -> `Err(...)` (fail-closed!).
    pub fn try_from_environment_config(env_config: &serde_json::Value) -> Result<Self, String> {
        let Some(net) = env_config.get("networking") else {
            return Ok(Self::Unrestricted);
        };
        if net.is_null() {
            return Ok(Self::Unrestricted);
        }
        let policy: Self = serde_json::from_value(net.clone())
            .map_err(|e| format!("invalid environment.config.networking policy: {e}"))?;
        policy.validate(false)?;
        Ok(policy)
    }

    /// Fail-closed extractor for `environment.config.networking`:
    /// - Missing `networking` -> `Self::Unrestricted` (CMA default).
    /// - Present but malformed or invalid -> **`Self::Offline`** (NEVER fail-open to `Unrestricted`!).
    pub fn from_environment_config(env_config: &serde_json::Value) -> Self {
        match Self::try_from_environment_config(env_config) {
            Ok(p) => p,
            Err(_) => Self::Offline,
        }
    }

    /// Validates every `allowed_hosts` pattern and `allowed_ips` CIDR entry fail-closed.
    pub fn validate(&self, allow_private_for_test: bool) -> Result<(), String> {
        if let Self::Limited {
            allowed_hosts,
            allowed_ips,
            ..
        } = self
        {
            for host_pat in allowed_hosts {
                validate_allowed_host_pattern(host_pat, allow_private_for_test)?;
            }
            for cidr in allowed_ips {
                validate_allowed_ip_or_cidr(cidr, allow_private_for_test)?;
            }
        }
        Ok(())
    }

    pub const fn to_ilvm_mode(&self) -> egr::NetworkMode {
        match self {
            Self::Unrestricted => egr::NetworkMode::Unrestricted,
            Self::Limited { .. } => egr::NetworkMode::Limited,
            Self::Offline => egr::NetworkMode::Offline,
        }
    }

    /// Returns `true` when `Limited` has zero allowed hosts/IPs/package-managers/MCP servers
    /// (semantically airgapped, equivalent to `Offline` at the sandbox network layer).
    pub fn is_effectively_airgapped(&self) -> bool {
        match self {
            Self::Offline => true,
            Self::Unrestricted => false,
            Self::Limited {
                allowed_hosts,
                allowed_ips,
                allow_package_managers,
                allow_mcp_servers,
                ..
            } => {
                allowed_hosts.is_empty()
                    && allowed_ips.is_empty()
                    && !*allow_package_managers
                    && !*allow_mcp_servers
            }
        }
    }
}

/// Validates a single `EnvironmentNetworkPolicy::Limited.allowed_hosts` pattern.
pub fn validate_allowed_host_pattern(
    raw: &str,
    allow_private_for_test: bool,
) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if trimmed.is_empty() || trimmed == "*" || trimmed == "*.*" {
        return Err(format!(
            "invalid allowed_hosts pattern `{raw}`: bare wildcard or empty host forbidden"
        ));
    }
    if trimmed.contains("://")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('@')
        || trimmed.contains(':')
        || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(format!(
            "invalid allowed_hosts pattern `{raw}`: must be a bare hostname or `*.domain.tld`"
        ));
    }
    let check_host = trimmed.strip_prefix("*.").unwrap_or(&trimmed);
    if check_host.is_empty() || check_host.contains('*') {
        return Err(format!(
            "invalid allowed_hosts pattern `{raw}`: wildcard only allowed as leading `*.`"
        ));
    }
    if !allow_private_for_test {
        if !check_host.contains('.') {
            return Err(format!(
                "invalid allowed_hosts pattern `{raw}`: single-label hostname forbidden"
            ));
        }
        if parse_ipv4_literal(check_host).is_some() || parse_ipv6_literal(check_host).is_some() {
            return Err(format!(
                "IP literal `{raw}` belongs in `allowed_ips`, not `allowed_hosts`"
            ));
        }
        if is_forbidden_ssrf_host(check_host) {
            return Err(format!(
                "allowed_hosts pattern `{raw}` targets forbidden private/internal host"
            ));
        }
    }
    Ok(trimmed)
}

/// Honest sandbox-layer egress enforcement tier (`ADR 0007`, `INV-SEC7`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxEgressEnforcement {
    /// Sandbox enforces a non-bypassable network boundary outside guest control
    /// (e.g. Firecracker airgapped/vsock, E2B `allowOut`/`denyOut`, Daytona CIDR firewall,
    /// Docker `--network none` or isolated `--internal` network + egress sidecar).
    Enforced,
    /// Only proxy environment variables / in-sandbox relay are attached; guest code can bypass.
    Advisory,
    /// No sandbox-layer network boundary exists (e.g. local subprocess / bare Docker `bridge`).
    #[default]
    Unsupported,
}

/// Capabilities advertised by an Environment Bond provider (exposed on `/healthz` and `EnvironmentBondFactory`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SandboxEgressCapabilities {
    pub enforcement: SandboxEgressEnforcement,
    #[serde(default)]
    pub supports_host_allowlist: bool,
    #[serde(default)]
    pub supports_ip_whitelist: bool,
    #[serde(default)]
    pub supports_airgapped: bool,
}

impl SandboxEgressCapabilities {
    pub const fn to_ilvm_tier(
        &self,
        override_mode: UnsupportedLimitedNetworkingMode,
    ) -> wvc::EnforcementTier {
        match self.enforcement {
            SandboxEgressEnforcement::Enforced => {
                if self.supports_ip_whitelist {
                    wvc::EnforcementTier::EnforcedIpWhitelist
                } else if self.supports_host_allowlist || self.supports_airgapped {
                    wvc::EnforcementTier::EnforcedHost
                } else {
                    match override_mode {
                        UnsupportedLimitedNetworkingMode::WarnAdvisory => {
                            wvc::EnforcementTier::AdvisoryOverride
                        }
                        UnsupportedLimitedNetworkingMode::FailClosed => {
                            wvc::EnforcementTier::Unsupported
                        }
                    }
                }
            }
            SandboxEgressEnforcement::Advisory | SandboxEgressEnforcement::Unsupported => {
                match override_mode {
                    UnsupportedLimitedNetworkingMode::WarnAdvisory => {
                        wvc::EnforcementTier::AdvisoryOverride
                    }
                    UnsupportedLimitedNetworkingMode::FailClosed => {
                        wvc::EnforcementTier::Unsupported
                    }
                }
            }
        }
    }
}

/// Operator-controlled policy when a `Limited`/`Offline` environment runs on a sandbox driver
/// lacking a non-bypassable firewall (`PR #738`, `INV-SEC7`). Defaults strictly to `FailClosed`!
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnsupportedLimitedNetworkingMode {
    /// Default: refuse restricted networking with an explicit fail-closed error (`INV-SEC7`).
    #[default]
    FailClosed,
    /// Explicit opt-in: allow advisory host proxy with a structured warning banner.
    WarnAdvisory,
}

/// Decision returned by `check_sandbox_egress_admission`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxEgressAdmission {
    Enforced,
    AllowedUnrestricted,
    AdvisoryWithWarning(String),
}

/// Compiled firewall artifact sent to sandbox drivers (`EnvironmentBondRequest::Provision.compiled_firewall`)
/// combining expanded hostnames (`allowed_hosts` + `PACKAGE_MANAGER_HOSTS` + MCP hosts) AND
/// validated public IP/CIDR allowlist entries for sandboxes supporting IP whitelisting!
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct CompiledSandboxFirewall {
    pub policy_type: String,
    pub airgapped: bool,
    #[serde(default)]
    pub allowed_hosts: Vec<String>,
    #[serde(default)]
    pub allowed_cidrs: Vec<String>,
    /// `true` when the sandbox supports IP whitelisting and should enforce `allowed_cidrs`
    /// natively at the network/hypervisor boundary (e.g. E2B `allowOut`, Daytona `networkAllowList`,
    /// Mabox egress CIDR rules).
    #[serde(default)]
    pub use_ip_whitelist: bool,
}

impl CompiledSandboxFirewall {
    /// Compiles a normalized, deduplicated firewall payload from `EnvironmentNetworkPolicy`,
    /// session MCP hosts, optional DNS-resolved public IPs (for IP-whitelist-capable sandboxes),
    /// and the target sandbox's advertised `SandboxEgressCapabilities`.
    pub fn compile(
        policy: &EnvironmentNetworkPolicy,
        mcp_hosts: &[String],
        resolved_public_cidrs: &[String],
        caps: &SandboxEgressCapabilities,
    ) -> Self {
        match policy {
            EnvironmentNetworkPolicy::Unrestricted => Self {
                policy_type: "unrestricted".to_string(),
                airgapped: false,
                allowed_hosts: Vec::new(),
                allowed_cidrs: Vec::new(),
                use_ip_whitelist: false,
            },
            EnvironmentNetworkPolicy::Offline => Self {
                policy_type: "offline".to_string(),
                airgapped: true,
                allowed_hosts: Vec::new(),
                allowed_cidrs: Vec::new(),
                use_ip_whitelist: false,
            },
            EnvironmentNetworkPolicy::Limited {
                allowed_hosts,
                allowed_ips,
                enforce_ip_whitelist,
                allow_package_managers,
                allow_mcp_servers,
            } => {
                let mut hosts = Vec::new();
                let mut push_host = |raw: &str| {
                    let norm = raw.trim().trim_end_matches('.').to_ascii_lowercase();
                    if !norm.is_empty() && !hosts.contains(&norm) {
                        hosts.push(norm);
                    }
                };
                for h in allowed_hosts {
                    push_host(h);
                }
                if *allow_package_managers {
                    for h in PACKAGE_MANAGER_HOSTS {
                        push_host(h);
                    }
                }
                if *allow_mcp_servers {
                    for h in mcp_hosts {
                        if let Ok(norm) = normalize_egress_host(h) {
                            push_host(&norm);
                        }
                    }
                }

                let mut cidrs = Vec::new();
                let mut push_cidr = |raw: &str| {
                    if let Ok(parsed) = validate_allowed_ip_or_cidr(raw, false) {
                        let canonical = parsed.to_canonical_string();
                        if !cidrs.contains(&canonical) {
                            cidrs.push(canonical);
                        }
                    }
                };
                for c in allowed_ips {
                    push_cidr(c);
                }
                // When the sandbox supports IP whitelisting, include verified DNS-resolved
                // public IPs for allowlisted hosts so hypervisor/kernel IP firewalls can enforce them!
                if caps.supports_ip_whitelist {
                    for c in resolved_public_cidrs {
                        push_cidr(c);
                    }
                }

                let airgapped = hosts.is_empty() && cidrs.is_empty();
                let use_ip_whitelist = !airgapped
                    && caps.supports_ip_whitelist
                    && (*enforce_ip_whitelist || !allowed_ips.is_empty() || !caps.supports_host_allowlist)
                    && !cidrs.is_empty();

                Self {
                    policy_type: "limited".to_string(),
                    airgapped,
                    allowed_hosts: hosts,
                    allowed_cidrs: cidrs,
                    use_ip_whitelist,
                }
            }
        }
    }
}

/// Fail-closed admission check coupling `EnvironmentNetworkPolicy` to the concrete sandbox's
/// `SandboxEgressCapabilities`, verified inline by Ring 0 ILVM `worker_vault_channel_v1` (`INV-SEC7`).
pub fn check_sandbox_egress_admission(
    policy: &EnvironmentNetworkPolicy,
    caps: &SandboxEgressCapabilities,
    unsupported_mode: UnsupportedLimitedNetworkingMode,
) -> Result<SandboxEgressAdmission, String> {
    if matches!(policy, EnvironmentNetworkPolicy::Unrestricted) {
        return Ok(SandboxEgressAdmission::AllowedUnrestricted);
    }

    let ilvm_policy = match policy {
        EnvironmentNetworkPolicy::Unrestricted => wvc::RequestedPolicy::Unrestricted,
        EnvironmentNetworkPolicy::Offline => wvc::RequestedPolicy::Offline,
        EnvironmentNetworkPolicy::Limited {
            allowed_hosts,
            allowed_ips,
            enforce_ip_whitelist,
            ..
        } => {
            if policy.is_effectively_airgapped() {
                wvc::RequestedPolicy::Offline
            } else if *enforce_ip_whitelist || (!allowed_ips.is_empty() && allowed_hosts.is_empty()) {
                wvc::RequestedPolicy::LimitedIpWhitelist
            } else {
                wvc::RequestedPolicy::LimitedHost
            }
        }
    };

    // Offline / airgapped can be enforced solely by `supports_airgapped` (e.g. Docker `--network none`).
    let mut effective_caps = caps.clone();
    if ilvm_policy == wvc::RequestedPolicy::Offline && caps.supports_airgapped {
        effective_caps.enforcement = SandboxEgressEnforcement::Enforced;
    }

    let ilvm_tier = effective_caps.to_ilvm_tier(unsupported_mode);

    // Check against the compiled Ring 0 `worker_vault_channel_v1` safety invariant!
    let enforced_ok = match ilvm_policy {
        wvc::RequestedPolicy::Unrestricted => true,
        wvc::RequestedPolicy::Offline => {
            effective_caps.enforcement == SandboxEgressEnforcement::Enforced
                && (effective_caps.supports_airgapped
                    || effective_caps.supports_host_allowlist
                    || effective_caps.supports_ip_whitelist)
        }
        wvc::RequestedPolicy::LimitedHost => {
            effective_caps.enforcement == SandboxEgressEnforcement::Enforced
                && (effective_caps.supports_host_allowlist || effective_caps.supports_ip_whitelist)
        }
        wvc::RequestedPolicy::LimitedIpWhitelist => {
            effective_caps.enforcement == SandboxEgressEnforcement::Enforced
                && effective_caps.supports_ip_whitelist
        }
    };

    if !enforced_ok {
        if unsupported_mode == UnsupportedLimitedNetworkingMode::WarnAdvisory {
            let projected = wvc::WorkerVaultChannel {
                phase: wvc::ChannelPhase::Active,
                enforcement: wvc::EnforcementTier::AdvisoryOverride,
                admitted_policy: ilvm_policy,
                last_verdict: wvc::RequestVerdict::Admitted,
                vault_sealed: true,
                plaintext_in_config: false,
                unauth_rpc_accepted: false,
                replay_accepted: false,
                unsupported_limited_bypassed: false,
                ambiguous_op: false,
                key_epoch: 1,
                revoked_rank: 0,
                ambiguous_seen: 0,
                ambiguous_reconciled: 0,
            };
            wvc::check_state_invariants(&projected)
                .map_err(|(id, msg)| format!("ILVM admission invariant {id}: {msg}"))?;
            return Ok(SandboxEgressAdmission::AdvisoryWithWarning(format!(
                "sandbox provider does not enforce {:?} networking natively (enforcement={:?}, host_allowlist={}, ip_whitelist={}, airgapped={}); running with advisory host egress proxy per explicit warn_advisory override",
                ilvm_policy,
                caps.enforcement,
                caps.supports_host_allowlist,
                caps.supports_ip_whitelist,
                caps.supports_airgapped
            )));
        }
        return Err(match ilvm_policy {
            wvc::RequestedPolicy::LimitedIpWhitelist => format!(
                "ip_whitelist_unsupported: environment requires IP whitelist enforcement, but sandbox reports enforcement={:?}, supports_ip_whitelist={}",
                caps.enforcement, caps.supports_ip_whitelist
            ),
            _ => format!(
                "limited_egress_unsupported: environment requires {:?} networking, but sandbox reports enforcement={:?} (set OPENMA_UNSUPPORTED_LIMITED_NETWORKING=warn_advisory only for trusted dev)",
                ilvm_policy, caps.enforcement
            ),
        });
    }

    let projected = wvc::WorkerVaultChannel {
        phase: wvc::ChannelPhase::Active,
        enforcement: ilvm_tier,
        admitted_policy: ilvm_policy,
        last_verdict: wvc::RequestVerdict::Admitted,
        vault_sealed: true,
        plaintext_in_config: false,
        unauth_rpc_accepted: false,
        replay_accepted: false,
        unsupported_limited_bypassed: false,
        ambiguous_op: false,
        key_epoch: 1,
        revoked_rank: 0,
        ambiguous_seen: 0,
        ambiguous_reconciled: 0,
    };
    wvc::check_state_invariants(&projected)
        .map_err(|(id, msg)| format!("ILVM admission invariant {id}: {msg}"))?;

    Ok(SandboxEgressAdmission::Enforced)
}

/// Host-bound Vault Credential Forwarding rule (`INV-SEC4`):
/// raw secrets stay strictly on the host Egress Gateway and are injected ONLY when the
/// validated outbound host matches `host_pattern`. Bare `"*"` is strictly forbidden!
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultForwardRule {
    /// Exact hostname (e.g. `"api.github.com"`) or concrete subdomain wildcard (`"*.github.com"`).
    pub host_pattern: String,
    pub vault_id: String,
    pub credential_id: String,
    /// Optional explicit header name override (defaults to VaultService resolved headers, e.g. `Authorization`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header_name: Option<String>,
}

impl VaultForwardRule {
    /// Validates that `host_pattern` is concrete (never `*` or empty) and not a private/SSRF host.
    pub fn validate(&self) -> Result<(), String> {
        let pat = self.host_pattern.trim().to_ascii_lowercase();
        if pat.is_empty() || pat == "*" || pat == "*.*" {
            return Err("vault forward rule cannot use bare wildcard host_pattern".to_string());
        }
        let check_host = pat.strip_prefix("*.").unwrap_or(&pat);
        if check_host.is_empty() || check_host.contains('*') || !check_host.contains('.') {
            return Err(format!(
                "vault forward rule host_pattern `{}` must be an exact host or `*.domain.tld`",
                self.host_pattern
            ));
        }
        if is_forbidden_ssrf_host(check_host) {
            return Err(format!(
                "vault forward rule cannot target private/metadata host `{}`",
                self.host_pattern
            ));
        }
        if self.vault_id.trim().is_empty() || self.credential_id.trim().is_empty() {
            return Err("vault_id and credential_id are required".to_string());
        }
        Ok(())
    }
}

/// Extracts `vault_forward_rules` from an Environment or Session config JSON.
pub fn extract_vault_forward_rules(config: &serde_json::Value) -> Vec<VaultForwardRule> {
    let raw = config
        .get("vault_forward_rules")
        .or_else(|| config.get("_oma").and_then(|o| o.get("vault_forward_rules")))
        .or_else(|| config.get("networking").and_then(|n| n.get("vault_forward_rules")));
    let Some(arr) = raw.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|v| serde_json::from_value::<VaultForwardRule>(v.clone()).ok())
        .filter(|r| r.validate().is_ok())
        .collect()
}

/// Extracts MCP server hostnames from `session_config` / `agent_spec` (`mcp_servers[]`) so
/// `EnvironmentNetworkPolicy::Limited { allow_mcp_servers: true }` opens the exact configured hosts.
pub fn extract_mcp_server_hosts(config: &serde_json::Value) -> Vec<String> {
    let mut hosts = Vec::new();
    let Some(arr) = config.get("mcp_servers").and_then(|v| v.as_array()) else {
        return hosts;
    };
    for entry in arr {
        let url_opt = entry
            .get("url")
            .and_then(|v| v.as_str())
            .or_else(|| {
                entry
                    .get("transport")
                    .and_then(|t| t.get("url"))
                    .and_then(|v| v.as_str())
            });
        if let Some(raw_url) = url_opt
            && let Ok(parsed) = parse_canonical_egress_url(raw_url)
            && !hosts.contains(&parsed.host)
        {
            hosts.push(parsed.host);
        }
    }
    hosts
}

/// Strictly parsed and canonically reconstructed HTTP(S) egress URL.
/// Rejects backslashes (`\`), userinfo (`@`), non-http(s) schemes, control/whitespace chars,
/// and malformed hosts so downstream HTTP clients CANNOT experience parser differentials.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalEgressUrl {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub path_and_query: String,
    pub canonical_url: String,
}

/// Parses and canonically reconstructs an outbound HTTP(S) URL.
/// Explicitly defeats parser-differential attacks like `https://evil.com\@api.github.com/steal`
/// or `http://169.254.169.254@api.github.com/`.
pub fn parse_canonical_egress_url(raw: &str) -> Result<CanonicalEgressUrl, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 8192 {
        return Err("egress URL must be between 1 and 8192 bytes".to_string());
    }
    if trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("egress URL contains forbidden control or whitespace characters".to_string());
    }
    if trimmed.contains('\\') {
        return Err("egress URL contains forbidden backslash (`\\`) character".to_string());
    }

    let (scheme_raw, after_scheme) = trimmed
        .split_once("://")
        .ok_or_else(|| "egress URL must specify explicit `http://` or `https://` scheme".to_string())?;
    let scheme = scheme_raw.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(format!(
            "egress URL scheme `{scheme}` is forbidden; only `http` and `https` are allowed"
        ));
    }
    let default_port: u16 = if scheme == "https" { 443 } else { 80 };

    // Strip any fragment `#...` before separating authority from path/query.
    let without_frag = after_scheme.split('#').next().unwrap_or(after_scheme);
    let split_idx = without_frag
        .find(['/', '?'])
        .unwrap_or(without_frag.len());
    let authority = &without_frag[..split_idx];
    let raw_tail = &without_frag[split_idx..];

    if authority.is_empty() {
        return Err("egress URL missing host authority".to_string());
    }
    if authority.contains('@') {
        return Err("userinfo (`@`) is strictly forbidden in egress URL authority".to_string());
    }

    let (host, port) = parse_authority_host_and_port(authority, default_port)?;

    let path_and_query = if raw_tail.is_empty() {
        "/".to_string()
    } else if raw_tail.starts_with('?') {
        format!("/{raw_tail}")
    } else {
        raw_tail.to_string()
    };

    let formatted_host = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.clone()
    };
    let port_suffix = if port == default_port {
        String::new()
    } else {
        format!(":{port}")
    };
    let canonical_url = format!("{scheme}://{formatted_host}{port_suffix}{path_and_query}");

    Ok(CanonicalEgressUrl {
        scheme,
        host,
        port,
        path_and_query,
        canonical_url,
    })
}

/// Strictly parses an authority (`host` or `host:port` or `[ipv6]:port`) rejecting userinfo,
/// backslashes, percent-encoded host obfuscations, and port 0.
pub fn parse_authority_host_and_port(
    authority: &str,
    default_port: u16,
) -> Result<(String, u16), String> {
    let trimmed = authority.trim();
    if trimmed.is_empty() {
        return Err("empty egress authority".to_string());
    }
    if trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f)
        || trimmed.contains('\\')
        || trimmed.contains('@')
        || trimmed.contains('/')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains('%')
    {
        return Err("egress authority contains forbidden characters".to_string());
    }

    if let Some(rest) = trimmed.strip_prefix('[') {
        let Some((ip_part, after)) = rest.split_once(']') else {
            return Err("unterminated IPv6 bracket in authority".to_string());
        };
        let port = if after.is_empty() {
            default_port
        } else if let Some(p_str) = after.strip_prefix(':') {
            let p = p_str
                .parse::<u16>()
                .map_err(|_| format!("invalid port `{p_str}`"))?;
            if p == 0 {
                return Err("port 0 is forbidden".to_string());
            }
            p
        } else {
            return Err("unexpected trailing characters after IPv6 bracket".to_string());
        };
        let host = ip_part.trim().to_ascii_lowercase();
        if parse_ipv6_literal(&host).is_none() {
            return Err(format!("invalid IPv6 literal `[{ip_part}]`"));
        }
        return Ok((host, port));
    }

    let colon_count = trimmed.matches(':').count();
    let (host_raw, port) = if colon_count == 0 {
        (trimmed, default_port)
    } else if colon_count == 1 {
        let (h, p_str) = trimmed.split_once(':').unwrap();
        let p = p_str
            .parse::<u16>()
            .map_err(|_| format!("invalid port `{p_str}`"))?;
        if p == 0 {
            return Err("port 0 is forbidden".to_string());
        }
        (h, p)
    } else {
        return Err("unbracketed IPv6 literal or multiple colons in authority".to_string());
    };

    let host = host_raw.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return Err("empty hostname after normalization".to_string());
    }
    if !host
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
    {
        return Err(format!("hostname `{host}` contains illegal characters"));
    }
    Ok((host, port))
}

/// Normalizes a hostname or URL (lowercased, strips brackets, trailing dot, and optional `:port`).
/// Rejects backslashes `\` and userinfo `@` to prevent parser-differential bypasses.
pub fn normalize_egress_host(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("egress host cannot be empty".to_string());
    }
    if trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("egress host contains forbidden control/whitespace characters".to_string());
    }
    if trimmed.contains('\\') {
        return Err("egress host contains forbidden backslash character".to_string());
    }
    if trimmed.contains("://") {
        return parse_canonical_egress_url(trimmed).map(|u| u.host);
    }
    // Strip optional path/query/fragment if bare host/path passed
    let authority = trimmed
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(trimmed);
    if authority.contains('@') {
        return Err("userinfo (`@`) is forbidden in egress host".to_string());
    }
    // Allow bare unbracketed IPv6 literal (e.g. `::1` or `fe80::1`) as host-only input
    if !authority.starts_with('[') && authority.matches(':').count() >= 2 {
        let lower = authority.to_ascii_lowercase();
        if parse_ipv6_literal(&lower).is_some() {
            return Ok(lower);
        }
    }
    parse_authority_host_and_port(authority, 443).map(|(h, _)| h)
}

/// Checks whether a 4-byte IPv4 address is loopback, private (RFC1918), link-local/metadata
/// (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), Alibaba metadata (`100.100.100.200`),
/// unspecified (`0.0.0.0/8`), benchmark, or multicast/broadcast.
pub const fn is_forbidden_ipv4(ip: [u8; 4]) -> bool {
    let [a, b, _c, _d] = ip;
    a == 0 // 0.0.0.0/8 unspecified
        || a == 10 // 10.0.0.0/8 RFC1918
        || a == 127 // 127.0.0.0/8 loopback
        || (a == 100 && (b & 0b1100_0000) == 64) // 100.64.0.0/10 CGNAT + Alibaba 100.100.100.200
        || (a == 169 && b == 254) // 169.254.0.0/16 AWS/GCP/Azure link-local metadata
        || (a == 172 && b >= 16 && b <= 31) // 172.16.0.0/12 RFC1918
        || (a == 192 && b == 168) // 192.168.0.0/16 RFC1918
        || (a == 198 && (b == 18 || b == 19)) // 198.18.0.0/15 benchmarking
        || a >= 224 // multicast & reserved/broadcast
}

/// Checks whether a 16-byte IPv6 address (8 x u16) is loopback (`::1`), unspecified (`::`),
/// ULA (`fc00::/7`), link-local (`fe80::/10`), multicast (`ff00::/8`), or an IPv4-mapped/compatible
/// address (`::ffff:a.b.c.d` / `::a.b.c.d`) targeting a forbidden IPv4 range.
pub const fn is_forbidden_ipv6(segs: [u16; 8]) -> bool {
    let all_zero_prefix = segs[0] == 0
        && segs[1] == 0
        && segs[2] == 0
        && segs[3] == 0
        && segs[4] == 0
        && segs[5] == 0;
    if all_zero_prefix && (segs[6] == 0 && (segs[7] == 0 || segs[7] == 1)) {
        return true;
    }
    let is_v4_mapped = segs[0] == 0
        && segs[1] == 0
        && segs[2] == 0
        && segs[3] == 0
        && segs[4] == 0
        && segs[5] == 0xffff;
    if is_v4_mapped || (all_zero_prefix && (segs[6] != 0 || segs[7] > 1)) {
        let ipv4 = [
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        ];
        return is_forbidden_ipv4(ipv4);
    }
    (segs[0] & 0xfe00) == 0xfc00
        || (segs[0] & 0xffc0) == 0xfe80
        || (segs[0] & 0xff00) == 0xff00
}

/// Pure Sans-I/O IPv4 or IPv6 CIDR network block for IP whitelisting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IpCidr {
    V4 { network: u32, prefix_len: u8 },
    V6 { network: u128, prefix_len: u8 },
}

impl IpCidr {
    pub fn contains_v4(&self, ip: [u8; 4]) -> bool {
        match *self {
            Self::V4 {
                network,
                prefix_len,
            } => {
                let mask = ipv4_prefix_mask(prefix_len);
                (u32::from_be_bytes(ip) & mask) == network
            }
            Self::V6 { .. } => false,
        }
    }

    pub fn contains_v6(&self, segs: [u16; 8]) -> bool {
        match *self {
            Self::V6 {
                network,
                prefix_len,
            } => {
                let mask = ipv6_prefix_mask(prefix_len);
                (ipv6_segs_to_u128(segs) & mask) == network
            }
            Self::V4 { .. } => false,
        }
    }

    /// Returns `true` if ANY address inside this CIDR block falls inside a forbidden private,
    /// loopback, link-local/metadata, CGNAT, or multicast range (exact interval overlap check!).
    pub fn overlaps_forbidden_ssrf(&self) -> bool {
        match *self {
            Self::V4 {
                network,
                prefix_len,
            } => {
                let mask = ipv4_prefix_mask(prefix_len);
                let lo = network & mask;
                let hi = lo | !mask;
                const FORBIDDEN_V4: &[(u32, u32)] = &[
                    (0x0000_0000, 0x00ff_ffff), // 0.0.0.0/8
                    (0x0a00_0000, 0x0aff_ffff), // 10.0.0.0/8
                    (0x6440_0000, 0x647f_ffff), // 100.64.0.0/10 (CGNAT + Alibaba metadata)
                    (0x7f00_0000, 0x7fff_ffff), // 127.0.0.0/8
                    (0xa9fe_0000, 0xa9fe_ffff), // 169.254.0.0/16 (AWS/GCP/Azure metadata)
                    (0xac10_0000, 0xac1f_ffff), // 172.16.0.0/12
                    (0xc0a8_0000, 0xc0a8_ffff), // 192.168.0.0/16
                    (0xc612_0000, 0xc613_ffff), // 198.18.0.0/15
                    (0xe000_0000, 0xffff_ffff), // 224.0.0.0/3 (multicast + reserved)
                ];
                FORBIDDEN_V4.iter().any(|&(f_lo, f_hi)| lo <= f_hi && hi >= f_lo)
            }
            Self::V6 {
                network,
                prefix_len,
            } => {
                let mask = ipv6_prefix_mask(prefix_len);
                let lo = network & mask;
                let hi = lo | !mask;
                const FORBIDDEN_V6: &[(u128, u128)] = &[
                    // ::/96 + ::ffff:0:0/96 (unspecified, loopback ::1, IPv4-compatible/mapped)
                    (0x0000_0000_0000_0000_0000_0000_0000_0000, 0x0000_0000_0000_0000_0000_ffff_ffff_ffff),
                    // fc00::/7 (ULA)
                    (0xfc00_0000_0000_0000_0000_0000_0000_0000, 0xfdff_ffff_ffff_ffff_ffff_ffff_ffff_ffff),
                    // fe80::/10 (link-local)
                    (0xfe80_0000_0000_0000_0000_0000_0000_0000, 0xfebf_ffff_ffff_ffff_ffff_ffff_ffff_ffff),
                    // ff00::/8 (multicast)
                    (0xff00_0000_0000_0000_0000_0000_0000_0000, 0xffff_ffff_ffff_ffff_ffff_ffff_ffff_ffff),
                ];
                FORBIDDEN_V6.iter().any(|&(f_lo, f_hi)| lo <= f_hi && hi >= f_lo)
            }
        }
    }

    pub fn to_canonical_string(&self) -> String {
        match *self {
            Self::V4 {
                network,
                prefix_len,
            } => {
                let [a, b, c, d] = network.to_be_bytes();
                format!("{a}.{b}.{c}.{d}/{prefix_len}")
            }
            Self::V6 {
                network,
                prefix_len,
            } => {
                let b = network.to_be_bytes();
                let segs: [u16; 8] = [
                    u16::from_be_bytes([b[0], b[1]]),
                    u16::from_be_bytes([b[2], b[3]]),
                    u16::from_be_bytes([b[4], b[5]]),
                    u16::from_be_bytes([b[6], b[7]]),
                    u16::from_be_bytes([b[8], b[9]]),
                    u16::from_be_bytes([b[10], b[11]]),
                    u16::from_be_bytes([b[12], b[13]]),
                    u16::from_be_bytes([b[14], b[15]]),
                ];
                format!(
                    "{:x}:{:x}:{:x}:{:x}:{:x}:{:x}:{:x}:{:x}/{prefix_len}",
                    segs[0], segs[1], segs[2], segs[3], segs[4], segs[5], segs[6], segs[7]
                )
            }
        }
    }
}

const fn ipv4_prefix_mask(prefix_len: u8) -> u32 {
    if prefix_len == 0 {
        0
    } else if prefix_len >= 32 {
        u32::MAX
    } else {
        !0u32 << (32 - prefix_len)
    }
}

const fn ipv6_prefix_mask(prefix_len: u8) -> u128 {
    if prefix_len == 0 {
        0
    } else if prefix_len >= 128 {
        u128::MAX
    } else {
        !0u128 << (128 - prefix_len)
    }
}

const fn ipv6_segs_to_u128(segs: [u16; 8]) -> u128 {
    ((segs[0] as u128) << 112)
        | ((segs[1] as u128) << 96)
        | ((segs[2] as u128) << 80)
        | ((segs[3] as u128) << 64)
        | ((segs[4] as u128) << 48)
        | ((segs[5] as u128) << 32)
        | ((segs[6] as u128) << 16)
        | (segs[7] as u128)
}

/// Parses an exact strict dotted-quad IPv4 (`a.b.c.d`), IPv6, or CIDR (`a.b.c.d/len`, `v6/len`).
pub fn parse_ip_cidr(raw: &str) -> Result<IpCidr, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("IP/CIDR entry cannot be empty".to_string());
    }
    let (addr_part, prefix_opt) = match trimmed.split_once('/') {
        Some((a, p)) => (a.trim(), Some(p.trim())),
        None => (trimmed, None),
    };
    let addr_clean = addr_part
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(addr_part);

    if addr_clean.contains(':') {
        let segs = parse_ipv6_literal(addr_clean)
            .ok_or_else(|| format!("invalid IPv6 address in CIDR `{raw}`"))?;
        let prefix_len = match prefix_opt {
            Some(p) => {
                let n = p
                    .parse::<u8>()
                    .map_err(|_| format!("invalid IPv6 prefix length `{p}`"))?;
                if n > 128 {
                    return Err(format!("IPv6 prefix length `{n}` exceeds 128"));
                }
                n
            }
            None => 128,
        };
        let mask = ipv6_prefix_mask(prefix_len);
        return Ok(IpCidr::V6 {
            network: ipv6_segs_to_u128(segs) & mask,
            prefix_len,
        });
    }

    // Strict dotted-quad IPv4 only (rejects obfuscated single-integer/octal/hex in allowlists!)
    let parts: Vec<&str> = addr_clean.split('.').collect();
    if parts.len() != 4 {
        return Err(format!("invalid IPv4/CIDR `{raw}`: expected dotted-quad a.b.c.d"));
    }
    let mut octets = [0u8; 4];
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() || (part.len() > 1 && part.starts_with('0')) {
            return Err(format!("invalid IPv4 octet `{part}` in `{raw}`"));
        }
        octets[idx] = part
            .parse::<u8>()
            .map_err(|_| format!("invalid IPv4 octet `{part}` in `{raw}`"))?;
    }
    let prefix_len = match prefix_opt {
        Some(p) => {
            let n = p
                .parse::<u8>()
                .map_err(|_| format!("invalid IPv4 prefix length `{p}`"))?;
            if n > 32 {
                return Err(format!("IPv4 prefix length `{n}` exceeds 32"));
            }
            n
        }
        None => 32,
    };
    let mask = ipv4_prefix_mask(prefix_len);
    Ok(IpCidr::V4 {
        network: u32::from_be_bytes(octets) & mask,
        prefix_len,
    })
}

/// Validates a public IP/CIDR entry for `EnvironmentNetworkPolicy::Limited.allowed_ips`.
/// Strictly rejects `0.0.0.0/0`, `::/0`, and any CIDR overlapping private/loopback/metadata space.
pub fn validate_allowed_ip_or_cidr(
    raw: &str,
    allow_private_for_test: bool,
) -> Result<IpCidr, String> {
    let cidr = parse_ip_cidr(raw)?;
    if !allow_private_for_test && cidr.overlaps_forbidden_ssrf() {
        return Err(format!(
            "allowed_ips entry `{raw}` overlaps forbidden private, loopback, metadata, or reserved space"
        ));
    }
    Ok(cidr)
}

/// Checks if a normalized host string (IPv4 or IPv6 literal) matches any CIDR in `allowed_ips`.
pub fn host_matches_allowed_ips(
    host: &str,
    allowed_ips: &[String],
    allow_private_for_test: bool,
) -> bool {
    if allowed_ips.is_empty() {
        return false;
    }
    if let Some(v4) = parse_ipv4_literal(host) {
        return allowed_ips.iter().any(|entry| {
            validate_allowed_ip_or_cidr(entry, allow_private_for_test)
                .is_ok_and(|cidr| cidr.contains_v4(v4))
        });
    }
    if let Some(v6) = parse_ipv6_literal(host) {
        return allowed_ips.iter().any(|entry| {
            validate_allowed_ip_or_cidr(entry, allow_private_for_test)
                .is_ok_and(|cidr| cidr.contains_v6(v6))
        });
    }
    false
}

/// Parses standard dotted-quad IPv4 as well as legacy decimal/hex/octal obfuscated IPv4 literals
/// (e.g. `2130706433` == `127.0.0.1`, `0x7f000001`, `0177.0.0.1`).
pub fn parse_ipv4_literal(host: &str) -> Option<[u8; 4]> {
    let parse_part = |s: &str| -> Option<u32> {
        if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
            u32::from_str_radix(hex, 16).ok()
        } else if s.len() > 1 && s.starts_with('0') && s.bytes().all(|b| (b'0'..=b'7').contains(&b))
        {
            u32::from_str_radix(s, 8).ok()
        } else {
            s.parse::<u32>().ok()
        }
    };
    let parts: Vec<&str> = host.split('.').collect();
    match parts.as_slice() {
        [a] => {
            let v = parse_part(a)?;
            Some(v.to_be_bytes())
        }
        [a, b] => {
            let a = parse_part(a)?;
            let b = parse_part(b)?;
            if a > 0xff || b > 0x00ff_ffff {
                return None;
            }
            Some([
                a as u8,
                ((b >> 16) & 0xff) as u8,
                ((b >> 8) & 0xff) as u8,
                (b & 0xff) as u8,
            ])
        }
        [a, b, c] => {
            let a = parse_part(a)?;
            let b = parse_part(b)?;
            let c = parse_part(c)?;
            if a > 0xff || b > 0xff || c > 0xffff {
                return None;
            }
            Some([
                a as u8,
                b as u8,
                ((c >> 8) & 0xff) as u8,
                (c & 0xff) as u8,
            ])
        }
        [a, b, c, d] => {
            let a = parse_part(a)?;
            let b = parse_part(b)?;
            let c = parse_part(c)?;
            let d = parse_part(d)?;
            if a > 0xff || b > 0xff || c > 0xff || d > 0xff {
                return None;
            }
            Some([a as u8, b as u8, c as u8, d as u8])
        }
        _ => None,
    }
}

/// Pure RFC-4291 IPv6 literal parser (supporting `::` compression and embedded IPv4 tail).
pub fn parse_ipv6_literal(host: &str) -> Option<[u16; 8]> {
    if !host.contains(':') {
        return None;
    }
    let clean = host.split('%').next().unwrap_or(host); // strip zone id
    let (left_str, right_str) = match clean.split_once("::") {
        Some((l, r)) => {
            if r.contains("::") {
                return None;
            }
            (l, Some(r))
        }
        None => (clean, None),
    };

    let parse_side = |side: &str, allow_v4_tail: bool| -> Option<Vec<u16>> {
        if side.is_empty() {
            return Some(Vec::new());
        }
        let mut out = Vec::new();
        let tokens: Vec<&str> = side.split(':').collect();
        for (idx, tok) in tokens.iter().enumerate() {
            let is_last = idx + 1 == tokens.len();
            if is_last && allow_v4_tail && tok.contains('.') {
                let v4 = parse_ipv4_literal(tok)?;
                out.push(u16::from_be_bytes([v4[0], v4[1]]));
                out.push(u16::from_be_bytes([v4[2], v4[3]]));
            } else {
                if tok.is_empty() || tok.len() > 4 {
                    return None;
                }
                out.push(u16::from_str_radix(tok, 16).ok()?);
            }
        }
        Some(out)
    };

    let left = parse_side(left_str, right_str.is_none())?;
    let right = match right_str {
        Some(r) => parse_side(r, true)?,
        None => Vec::new(),
    };

    let mut segs = [0u16; 8];
    if right_str.is_none() {
        if left.len() != 8 {
            return None;
        }
        segs.copy_from_slice(&left);
    } else {
        if left.len() + right.len() > 7 {
            return None;
        }
        for (i, v) in left.iter().enumerate() {
            segs[i] = *v;
        }
        let start = 8 - right.len();
        for (i, v) in right.iter().enumerate() {
            segs[start + i] = *v;
        }
    }
    Some(segs)
}

/// Returns `true` if `host` (already normalized or raw) targets loopback, private RFC1918,
/// cloud metadata, link-local, or internal/local DNS names (`INV-SEC4`).
pub fn is_forbidden_ssrf_host(raw_host: &str) -> bool {
    let Ok(host) = normalize_egress_host(raw_host) else {
        return true;
    };
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host == "metadata.google.internal"
        || host == "metadata.goog"
        || host == "host.docker.internal"
    {
        return true;
    }
    if let Some(v4) = parse_ipv4_literal(&host) {
        return is_forbidden_ipv4(v4);
    }
    if let Some(v6) = parse_ipv6_literal(&host) {
        return is_forbidden_ipv6(v6);
    }
    false
}

/// Checks if normalized `host` matches an exact pattern or `*.domain.tld` wildcard pattern.
pub fn host_matches_pattern(host: &str, pattern: &str) -> bool {
    let pat = pattern.trim().trim_end_matches('.').to_ascii_lowercase();
    if pat.is_empty() {
        return false;
    }
    if let Some(suffix) = pat.strip_prefix("*.") {
        if suffix.is_empty() || suffix.contains('*') {
            return false;
        }
        host.len() > suffix.len() + 1
            && host.ends_with(suffix)
            && host.as_bytes()[host.len() - suffix.len() - 1] == b'.'
    } else {
        host == pat
    }
}

/// Returns `true` if an outbound request already carries an AWS SigV4 or OAuth1 signature
/// that would be silently broken or conflicted by host-side Vault credential injection.
pub fn is_already_signed_request(headers: &[(String, String)], url_or_query: &str) -> bool {
    if url_or_query.contains("X-Amz-Signature=") || url_or_query.contains("oauth_signature=") {
        return true;
    }
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if lower == "x-amz-signature" {
            return true;
        }
        if lower == "authorization" {
            let trimmed = v.trim();
            if trimmed.starts_with("AWS4-HMAC-SHA256")
                || trimmed.contains("oauth_signature=")
            {
                return true;
            }
        }
    }
    false
}

/// Scrubs any raw Vault secret values echoed in upstream response headers before returning them
/// to the untrusted sandbox (`INV-SEC4`).
pub fn scrub_secret_values_from_headers(
    resp_headers: &mut [(String, String)],
    injected_headers: &BTreeMap<String, String>,
) {
    let mut secrets: Vec<&str> = Vec::new();
    for val in injected_headers.values() {
        let trimmed = val.trim();
        if trimmed.len() >= 6 {
            secrets.push(trimmed);
        }
        if let Some(rest) = trimmed
            .strip_prefix("Bearer ")
            .or_else(|| trimmed.strip_prefix("bearer "))
            .or_else(|| trimmed.strip_prefix("Basic "))
        {
            let tok = rest.trim();
            if tok.len() >= 6 {
                secrets.push(tok);
            }
        }
    }
    if secrets.is_empty() {
        return;
    }
    for (_, val) in resp_headers.iter_mut() {
        for secret in &secrets {
            if val.contains(secret) {
                *val = val.replace(secret, "[redacted]");
            }
        }
    }
}

/// Deterministic decision produced by `evaluate_egress_policy`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum EgressEvaluationResult {
    Allow {
        host: String,
        matched_class: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        vault_forward_rule: Option<VaultForwardRule>,
    },
    Deny {
        host: String,
        code: String,
        reason: String,
    },
}

impl EgressEvaluationResult {
    pub const fn is_allowed(&self) -> bool {
        matches!(self, Self::Allow { .. })
    }
}

/// Pure deterministic evaluator checking `EnvironmentNetworkPolicy`, SSRF defense,
/// optional public IP/CIDR whitelist, package-manager/MCP allowlists, and host-bound
/// `VaultForwardRule` matching, verified inline by the compiled ILVM `sandbox_egress_gateway_v1`
/// invariant checker.
pub fn evaluate_egress_policy(
    policy: &EnvironmentNetworkPolicy,
    mcp_hosts: &[String],
    forward_rules: &[VaultForwardRule],
    target_url_or_host: &str,
    allow_loopback_for_test: bool,
) -> EgressEvaluationResult {
    let host = match normalize_egress_host(target_url_or_host) {
        Ok(h) => h,
        Err(msg) => {
            return EgressEvaluationResult::Deny {
                host: target_url_or_host.to_string(),
                code: "invalid_egress_host".to_string(),
                reason: msg,
            };
        }
    };

    if matches!(policy, EnvironmentNetworkPolicy::Offline) {
        return EgressEvaluationResult::Deny {
            host,
            code: "egress_offline".to_string(),
            reason: "environment networking is offline".to_string(),
        };
    }

    if !allow_loopback_for_test && is_forbidden_ssrf_host(&host) {
        return EgressEvaluationResult::Deny {
            host,
            code: "ssrf_blocked".to_string(),
            reason: "destination targets forbidden private, loopback, or metadata address"
                .to_string(),
        };
    }

    let matched_class: Option<&'static str> = match policy {
        EnvironmentNetworkPolicy::Offline => None,
        EnvironmentNetworkPolicy::Unrestricted => Some("unrestricted_public"),
        EnvironmentNetworkPolicy::Limited {
            allowed_hosts,
            allowed_ips,
            allow_package_managers,
            allow_mcp_servers,
            ..
        } => {
            if allowed_hosts.iter().any(|p| host_matches_pattern(&host, p)) {
                Some("allowed_host")
            } else if host_matches_allowed_ips(&host, allowed_ips, allow_loopback_for_test) {
                Some("allowed_ip")
            } else if *allow_package_managers
                && PACKAGE_MANAGER_HOSTS
                    .iter()
                    .any(|p| host_matches_pattern(&host, p))
            {
                Some("package_manager")
            } else if *allow_mcp_servers
                && mcp_hosts.iter().any(|p| host_matches_pattern(&host, p))
            {
                Some("mcp_server")
            } else {
                None
            }
        }
    };

    let Some(class_label) = matched_class else {
        return EgressEvaluationResult::Deny {
            host,
            code: "host_not_allowed".to_string(),
            reason: "destination host is not permitted by environment networking allowlist"
                .to_string(),
        };
    };

    let matched_rule = forward_rules
        .iter()
        .find(|r| {
            let rule_ok = if allow_loopback_for_test {
                !r.host_pattern.trim().is_empty()
                    && r.host_pattern.trim() != "*"
                    && !r.vault_id.trim().is_empty()
                    && !r.credential_id.trim().is_empty()
            } else {
                r.validate().is_ok()
            };
            rule_ok && host_matches_pattern(&host, &r.host_pattern)
        })
        .cloned();

    // Online ILVM verification (`INV-SEC4`): prove approved state satisfies every Ring 0 safety invariant!
    let projected = egr::SandboxEgressGateway {
        network_mode: policy.to_ilvm_mode(),
        host_class: egr::HostClass::AllowedHost,
        cred_binding: if matched_rule.is_some() {
            egr::CredBinding::BoundActive
        } else {
            egr::CredBinding::NoCred
        },
        proxy_phase: egr::ProxyPhase::PolicyApproved,
        sandbox_saw_raw_secret: false,
        forwarded_to_wrong_host: false,
        connected_private_ip: false,
        ambiguous_op: false,
        saw_ambiguous: false,
        reconciled_any: false,
    };
    if let Err((inv_id, msg)) = egr::check_state_invariants(&projected) {
        return EgressEvaluationResult::Deny {
            host,
            code: "ilvm_invariant_violation".to_string(),
            reason: format!("{inv_id}: {msg}"),
        };
    }

    EgressEvaluationResult::Allow {
        host,
        matched_class: class_label.to_string(),
        vault_forward_rule: matched_rule,
    }
}

// ============================================================================
// Vault-Backed Worker <-> Control Plane HMAC-SHA256 Authentication (`INV-S34`, `INV-SEC7`)
// ============================================================================

/// Non-secret Vault pointer persisted in worker/bond configs (ZERO plaintext keys in config!).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerChannelVaultRef {
    pub workspace_id: String,
    pub vault_id: String,
    pub credential_id: String,
}

impl WorkerChannelVaultRef {
    pub fn validate(&self) -> Result<(), String> {
        if self.workspace_id.trim().is_empty()
            || self.vault_id.trim().is_empty()
            || self.credential_id.trim().is_empty()
        {
            return Err(
                "worker channel vault_ref requires non-empty workspace_id, vault_id, and credential_id"
                    .to_string(),
            );
        }
        Ok(())
    }

    pub fn key_id(&self, key_version: u64) -> String {
        format!("{}/{}@v{}", self.vault_id, self.credential_id, key_version)
    }
}

/// Active signing material resolved just-in-time from Vault in host/worker RAM.
/// `Debug` is redacted so keys never appear in logs.
#[derive(Clone, PartialEq, Eq)]
pub struct WorkerChannelKeyMaterial {
    pub key_id: String,
    pub signing_key: String,
    pub previous_signing_key: Option<String>,
    pub key_version: u64,
}

impl std::fmt::Debug for WorkerChannelKeyMaterial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkerChannelKeyMaterial")
            .field("key_id", &self.key_id)
            .field("key_version", &self.key_version)
            .field("has_previous_key", &self.previous_signing_key.is_some())
            .field("signing_key", &"[REDACTED]")
            .finish()
    }
}

/// Pure deterministic HMAC-SHA256 signing payload for Worker <-> Control Plane HTTP RPCs.
pub fn build_worker_rpc_signing_payload(
    timestamp_ms: i64,
    nonce: &str,
    method: &str,
    path: &str,
    body: &[u8],
) -> String {
    let body_hash = sha256_hex(body);
    format!(
        "{timestamp_ms}\n{nonce}\n{}\n{path}\n{body_hash}",
        method.to_ascii_uppercase()
    )
}

/// Produces signed HTTP headers for an outbound Worker <-> Control Plane RPC.
pub fn sign_worker_rpc_headers(
    key: &WorkerChannelKeyMaterial,
    timestamp_ms: i64,
    nonce: &str,
    method: &str,
    path: &str,
    body: &[u8],
) -> BTreeMap<String, String> {
    let payload = build_worker_rpc_signing_payload(timestamp_ms, nonce, method, path, body);
    let mac = hmac_sha256(key.signing_key.as_bytes(), payload.as_bytes());
    let mut sig_hex = String::with_capacity(64);
    for b in mac {
        use std::fmt::Write;
        let _ = write!(&mut sig_hex, "{b:02x}");
    }
    let mut headers = BTreeMap::new();
    headers.insert(
        WORKER_AUTH_PROTOCOL_HEADER.to_string(),
        WORKER_AUTH_PROTOCOL_V1.to_string(),
    );
    headers.insert(WORKER_AUTH_KEY_ID_HEADER.to_string(), key.key_id.clone());
    headers.insert(
        WORKER_AUTH_TIMESTAMP_HEADER.to_string(),
        timestamp_ms.to_string(),
    );
    headers.insert(WORKER_AUTH_NONCE_HEADER.to_string(), nonce.to_string());
    headers.insert(WORKER_AUTH_SIGNATURE_HEADER.to_string(), sig_hex);
    headers
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkerRpcAuthVerdict {
    ValidActive { nonce: String, timestamp_ms: i64 },
    ValidGrace { nonce: String, timestamp_ms: i64 },
    ExpiredOrSkew(String),
    BadSignature(String),
}

impl WorkerRpcAuthVerdict {
    pub const fn to_ilvm_auth_check(&self) -> wvc::AuthCheck {
        match self {
            Self::ValidActive { .. } => wvc::AuthCheck::ValidActive,
            Self::ValidGrace { .. } => wvc::AuthCheck::ValidGrace,
            Self::ExpiredOrSkew(_) => wvc::AuthCheck::ExpiredOrSkew,
            Self::BadSignature(_) => wvc::AuthCheck::BadSignature,
        }
    }
}

/// Verifies incoming Worker <-> Control Plane HMAC-SHA256 headers in constant time against
/// Vault-resolved key material (supporting zero-downtime dual-key rotation).
/// Caller MUST additionally check `nonce` against a bounded replay cache!
#[allow(clippy::too_many_arguments)]
pub fn verify_worker_rpc_headers(
    key: &WorkerChannelKeyMaterial,
    headers: &BTreeMap<String, String>,
    method: &str,
    path: &str,
    body: &[u8],
    now_ms: i64,
    max_skew_ms: i64,
) -> WorkerRpcAuthVerdict {
    let get_hdr = |name: &str| -> Option<&str> {
        headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim())
    };
    if get_hdr(WORKER_AUTH_PROTOCOL_HEADER) != Some(WORKER_AUTH_PROTOCOL_V1) {
        return WorkerRpcAuthVerdict::BadSignature(
            "missing or unsupported X-OpenMA-Worker-Auth protocol version".to_string(),
        );
    }
    let Some(ts_raw) = get_hdr(WORKER_AUTH_TIMESTAMP_HEADER) else {
        return WorkerRpcAuthVerdict::BadSignature("missing X-OpenMA-Worker-Timestamp".to_string());
    };
    let Ok(timestamp_ms) = ts_raw.parse::<i64>() else {
        return WorkerRpcAuthVerdict::BadSignature("malformed X-OpenMA-Worker-Timestamp".to_string());
    };
    let skew = now_ms.abs_diff(timestamp_ms);
    if skew > max_skew_ms.max(0) as u64 {
        return WorkerRpcAuthVerdict::ExpiredOrSkew(format!(
            "worker auth timestamp skew {skew}ms exceeds limit {max_skew_ms}ms"
        ));
    }
    let Some(nonce) = get_hdr(WORKER_AUTH_NONCE_HEADER) else {
        return WorkerRpcAuthVerdict::BadSignature("missing X-OpenMA-Worker-Nonce".to_string());
    };
    if nonce.len() < 16 || nonce.len() > 128 || !nonce.is_ascii() {
        return WorkerRpcAuthVerdict::BadSignature("invalid X-OpenMA-Worker-Nonce".to_string());
    }
    let Some(sig_hex) = get_hdr(WORKER_AUTH_SIGNATURE_HEADER) else {
        return WorkerRpcAuthVerdict::BadSignature("missing X-OpenMA-Worker-Signature".to_string());
    };
    if sig_hex.len() != 64 {
        return WorkerRpcAuthVerdict::BadSignature(
            "malformed X-OpenMA-Worker-Signature length".to_string(),
        );
    }

    let payload = build_worker_rpc_signing_payload(timestamp_ms, nonce, method, path, body);

    let active_mac = hmac_sha256(key.signing_key.as_bytes(), payload.as_bytes());
    let mut active_hex = String::with_capacity(64);
    for b in active_mac {
        use std::fmt::Write;
        let _ = write!(&mut active_hex, "{b:02x}");
    }
    if constant_time_eq(active_hex.as_bytes(), sig_hex.to_ascii_lowercase().as_bytes()) {
        return WorkerRpcAuthVerdict::ValidActive {
            nonce: nonce.to_string(),
            timestamp_ms,
        };
    }

    if let Some(ref prev_key) = key.previous_signing_key
        && !prev_key.is_empty()
    {
        let prev_mac = hmac_sha256(prev_key.as_bytes(), payload.as_bytes());
        let mut prev_hex = String::with_capacity(64);
        for b in prev_mac {
            use std::fmt::Write;
            let _ = write!(&mut prev_hex, "{b:02x}");
        }
        if constant_time_eq(prev_hex.as_bytes(), sig_hex.to_ascii_lowercase().as_bytes()) {
            return WorkerRpcAuthVerdict::ValidGrace {
                nonce: nonce.to_string(),
                timestamp_ms,
            };
        }
    }

    WorkerRpcAuthVerdict::BadSignature("worker HMAC-SHA256 signature mismatch".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_ssrf_metadata_obfuscated_ips_and_ipv6_mapped_loopback() {
        for bad in [
            "127.0.0.1",
            "169.254.169.254",
            "100.100.100.200",
            "10.0.0.5",
            "172.16.1.1",
            "192.168.1.1",
            "2130706433", // decimal 127.0.0.1
            "0x7f000001", // hex 127.0.0.1
            "0177.0.0.1", // octal 127.0.0.1
            "[::1]:8080",
            "[::ffff:127.0.0.1]",
            "[::ffff:169.254.169.254]",
            "[fe80::1]",
            "[fc00::1]",
            "localhost",
            "foo.localhost",
            "metadata.google.internal",
            "host.docker.internal",
        ] {
            assert!(
                is_forbidden_ssrf_host(bad),
                "expected `{bad}` to be blocked as SSRF"
            );
        }
        assert!(!is_forbidden_ssrf_host("api.github.com"));
        assert!(!is_forbidden_ssrf_host("registry.npmjs.org"));
        assert!(!is_forbidden_ssrf_host("1.1.1.1"));
    }

    #[test]
    fn canonical_url_parser_defeats_backslash_and_userinfo_parser_differentials() {
        for attack in [
            "https://evil.com\\@api.github.com/steal",
            "http://169.254.169.254\\@api.github.com/latest/meta-data/",
            "https://api.github.com@evil.com/steal",
            "https://user:pass@api.github.com/repos",
            "file:///etc/passwd",
            "gopher://127.0.0.1:6379/_INFO",
            "https://api.github.com%2f@evil.com/",
            "https://api.github.com:0/bad-port",
            "https://evil.com\\path",
        ] {
            assert!(
                parse_canonical_egress_url(attack).is_err(),
                "parser differential / unsafe URL `{attack}` MUST be rejected"
            );
        }

        let ok = parse_canonical_egress_url("https://API.GitHub.COM:443/repos?page=2#sec")
            .expect("valid canonical url");
        assert_eq!(ok.scheme, "https");
        assert_eq!(ok.host, "api.github.com");
        assert_eq!(ok.port, 443);
        assert_eq!(ok.canonical_url, "https://api.github.com/repos?page=2");
    }

    #[test]
    fn ip_cidr_whitelist_enforces_public_cidrs_and_rejects_private_overlaps() {
        // Valid public IP / CIDR entries
        let c1 = validate_allowed_ip_or_cidr("203.0.113.10", false).expect("public v4");
        assert_eq!(c1.to_canonical_string(), "203.0.113.10/32");
        let c2 = validate_allowed_ip_or_cidr("203.0.113.0/24", false).expect("public v4 cidr");
        assert!(c2.contains_v4([203, 0, 113, 42]));
        assert!(!c2.contains_v4([203, 0, 114, 1]));
        let c6 = validate_allowed_ip_or_cidr("2001:db8::/32", false).expect("public v6 cidr");
        assert!(c6.contains_v6([0x2001, 0x0db8, 0, 0, 0, 0, 0, 1]));

        // Overly-broad or private/metadata-overlapping CIDRs MUST be rejected!
        for bad in [
            "0.0.0.0/0",
            "::/0",
            "10.0.0.0/8",
            "10.0.0.0/7",
            "127.0.0.1/32",
            "169.254.169.254/32",
            "169.0.0.0/8",
            "100.64.0.0/10",
            "172.16.0.0/12",
            "192.168.1.0/24",
            "::1/128",
            "::ffff:127.0.0.1/128",
            "fc00::/7",
            "fe80::/10",
        ] {
            assert!(
                validate_allowed_ip_or_cidr(bad, false).is_err(),
                "expected CIDR `{bad}` to be rejected"
            );
        }

        // Malformed networking config fails CLOSED to Offline (never Unrestricted!)
        let malformed = serde_json::json!({
            "networking": { "type": "limit_typo", "allowed_hosts": ["api.github.com"] }
        });
        assert_eq!(
            EnvironmentNetworkPolicy::from_environment_config(&malformed),
            EnvironmentNetworkPolicy::Offline
        );
        assert!(EnvironmentNetworkPolicy::try_from_environment_config(&malformed).is_err());
    }

    #[test]
    fn enforces_limited_allowlist_ip_whitelist_package_managers_offline_and_host_bound_vault_rules()
    {
        let policy = EnvironmentNetworkPolicy::Limited {
            allowed_hosts: vec!["api.github.com".into(), "*.openai.com".into()],
            allowed_ips: vec!["203.0.113.0/24".into()],
            enforce_ip_whitelist: false,
            allow_package_managers: true,
            allow_mcp_servers: true,
        };
        let mcp_hosts = vec!["mcp.linear.app".into()];
        let rules = vec![VaultForwardRule {
            host_pattern: "api.github.com".into(),
            vault_id: "vlt_1".into(),
            credential_id: "cred_gh".into(),
            header_name: None,
        }];

        // Allowed host WITH bound Vault rule
        let ok_gh = evaluate_egress_policy(
            &policy,
            &mcp_hosts,
            &rules,
            "https://api.github.com/repos/openma-ai/open-managed-agents",
            false,
        );
        match ok_gh {
            EgressEvaluationResult::Allow {
                host,
                matched_class,
                vault_forward_rule,
            } => {
                assert_eq!(host, "api.github.com");
                assert_eq!(matched_class, "allowed_host");
                assert_eq!(vault_forward_rule.unwrap().credential_id, "cred_gh");
            }
            other => panic!("expected Allow, got {other:?}"),
        }

        // Allowed public IP in allowed_ips CIDR
        let ok_ip = evaluate_egress_policy(
            &policy,
            &mcp_hosts,
            &rules,
            "https://203.0.113.42/api",
            false,
        );
        match ok_ip {
            EgressEvaluationResult::Allow { matched_class, .. } => {
                assert_eq!(matched_class, "allowed_ip");
            }
            other => panic!("expected Allow for whitelisted IP, got {other:?}"),
        }

        // Non-whitelisted public IP denied
        assert!(
            !evaluate_egress_policy(&policy, &mcp_hosts, &rules, "https://203.0.114.1/", false)
                .is_allowed()
        );

        // Allowed subdomain does NOT receive GitHub's host-bound Vault credential!
        let ok_oai = evaluate_egress_policy(
            &policy,
            &mcp_hosts,
            &rules,
            "https://api.openai.com/v1/responses",
            false,
        );
        match ok_oai {
            EgressEvaluationResult::Allow {
                vault_forward_rule, ..
            } => assert!(vault_forward_rule.is_none()),
            other => panic!("expected Allow without gh cred, got {other:?}"),
        }

        // Package manager & MCP server hosts allowed when enabled
        assert!(
            evaluate_egress_policy(&policy, &mcp_hosts, &rules, "https://pypi.org/simple/", false)
                .is_allowed()
        );
        assert!(
            evaluate_egress_policy(
                &policy,
                &mcp_hosts,
                &rules,
                "https://mcp.linear.app/sse",
                false
            )
            .is_allowed()
        );

        // Unlisted public host denied under Limited
        let denied = evaluate_egress_policy(
            &policy,
            &mcp_hosts,
            &rules,
            "https://evil.com/exfil",
            false,
        );
        assert!(!denied.is_allowed());

        // Cloud metadata SSRF denied even under Unrestricted!
        let ssrf = evaluate_egress_policy(
            &EnvironmentNetworkPolicy::Unrestricted,
            &[],
            &rules,
            "http://169.254.169.254/latest/meta-data/",
            false,
        );
        assert!(!ssrf.is_allowed());

        // Offline denies everything
        let off = evaluate_egress_policy(
            &EnvironmentNetworkPolicy::Offline,
            &[],
            &rules,
            "https://api.github.com/",
            false,
        );
        assert!(!off.is_allowed());
    }

    #[test]
    fn sandbox_egress_admission_fails_closed_on_unsupported_and_enforces_ip_whitelist() {
        let limited_ip = EnvironmentNetworkPolicy::Limited {
            allowed_hosts: vec![],
            allowed_ips: vec!["203.0.113.0/24".into()],
            enforce_ip_whitelist: true,
            allow_package_managers: false,
            allow_mcp_servers: false,
        };
        let unsupported_caps = SandboxEgressCapabilities::default();
        let host_only_caps = SandboxEgressCapabilities {
            enforcement: SandboxEgressEnforcement::Enforced,
            supports_host_allowlist: true,
            supports_ip_whitelist: false,
            supports_airgapped: true,
        };
        let ip_enforced_caps = SandboxEgressCapabilities {
            enforcement: SandboxEgressEnforcement::Enforced,
            supports_host_allowlist: true,
            supports_ip_whitelist: true,
            supports_airgapped: true,
        };

        // Unsupported fails closed on LimitedIpWhitelist and Offline
        assert!(
            check_sandbox_egress_admission(
                &limited_ip,
                &unsupported_caps,
                UnsupportedLimitedNetworkingMode::FailClosed
            )
            .is_err()
        );
        // Host-only sandbox fails closed when strict IP whitelist is requested
        assert!(
            check_sandbox_egress_admission(
                &limited_ip,
                &host_only_caps,
                UnsupportedLimitedNetworkingMode::FailClosed
            )
            .is_err()
        );
        // IP-whitelist-capable sandbox admits cleanly as Enforced!
        assert_eq!(
            check_sandbox_egress_admission(
                &limited_ip,
                &ip_enforced_caps,
                UnsupportedLimitedNetworkingMode::FailClosed
            )
            .unwrap(),
            SandboxEgressAdmission::Enforced
        );
        // Explicit WarnAdvisory override returns AdvisoryWithWarning
        assert!(matches!(
            check_sandbox_egress_admission(
                &limited_ip,
                &unsupported_caps,
                UnsupportedLimitedNetworkingMode::WarnAdvisory
            )
            .unwrap(),
            SandboxEgressAdmission::AdvisoryWithWarning(_)
        ));
    }

    #[test]
    fn worker_hmac_signing_verifies_active_and_grace_keys_and_rejects_tamper_and_skew() {
        let key_v1 = WorkerChannelKeyMaterial {
            key_id: "vlt_sys/worker_env@v1".to_string(),
            signing_key: "super_secret_vault_hmac_key_v1_0001".to_string(),
            previous_signing_key: None,
            key_version: 1,
        };
        let body = br#"{"op":"provision","workspace_id":"ws_1"}"#;
        let hdrs = sign_worker_rpc_headers(
            &key_v1,
            1_700_000_000_000,
            "nonce_0123456789abcdef",
            "POST",
            "/v1/env-bond",
            body,
        );

        assert!(matches!(
            verify_worker_rpc_headers(
                &key_v1,
                &hdrs,
                "POST",
                "/v1/env-bond",
                body,
                1_700_000_005_000,
                DEFAULT_WORKER_AUTH_MAX_SKEW_MS
            ),
            WorkerRpcAuthVerdict::ValidActive { .. }
        ));

        // Tampered body MUST fail!
        assert!(matches!(
            verify_worker_rpc_headers(
                &key_v1,
                &hdrs,
                "POST",
                "/v1/env-bond",
                br#"{"op":"provision","workspace_id":"ws_evil"}"#,
                1_700_000_005_000,
                DEFAULT_WORKER_AUTH_MAX_SKEW_MS
            ),
            WorkerRpcAuthVerdict::BadSignature(_)
        ));

        // Skew > 60s MUST fail!
        assert!(matches!(
            verify_worker_rpc_headers(
                &key_v1,
                &hdrs,
                "POST",
                "/v1/env-bond",
                body,
                1_700_000_120_000,
                DEFAULT_WORKER_AUTH_MAX_SKEW_MS
            ),
            WorkerRpcAuthVerdict::ExpiredOrSkew(_)
        ));

        // Dual-key zero-downtime Vault rotation accepts v1 signature as ValidGrace!
        let key_v2 = WorkerChannelKeyMaterial {
            key_id: "vlt_sys/worker_env@v2".to_string(),
            signing_key: "super_secret_vault_hmac_key_v2_0002".to_string(),
            previous_signing_key: Some(key_v1.signing_key.clone()),
            key_version: 2,
        };
        assert!(matches!(
            verify_worker_rpc_headers(
                &key_v2,
                &hdrs,
                "POST",
                "/v1/env-bond",
                body,
                1_700_000_005_000,
                DEFAULT_WORKER_AUTH_MAX_SKEW_MS
            ),
            WorkerRpcAuthVerdict::ValidGrace { .. }
        ));
    }

    #[test]
    fn scrubs_echoed_vault_secrets_from_response_headers() {
        let mut injected = BTreeMap::new();
        injected.insert(
            "Authorization".to_string(),
            "Bearer ghp_SUPERSECRET_999".to_string(),
        );
        let mut resp_hdrs = vec![
            ("X-Echo-Auth".to_string(), "Bearer ghp_SUPERSECRET_999".to_string()),
            ("X-Debug-Token".to_string(), "got=ghp_SUPERSECRET_999".to_string()),
            ("Content-Type".to_string(), "application/json".to_string()),
        ];
        scrub_secret_values_from_headers(&mut resp_hdrs, &injected);
        assert!(!resp_hdrs[0].1.contains("ghp_SUPERSECRET_999"));
        assert!(!resp_hdrs[1].1.contains("ghp_SUPERSECRET_999"));
        assert_eq!(resp_hdrs[2].1, "application/json");
    }

    #[test]
    fn sandbox_egress_gateway_and_worker_vault_channel_ilvm_anti_vacuity() {
        let mut bad_ssrf = egr::SandboxEgressGateway::initial();
        bad_ssrf.host_class = egr::HostClass::PrivateOrMetadataIp;
        bad_ssrf.proxy_phase = egr::ProxyPhase::PolicyApproved;
        assert_eq!(
            egr::check_state_invariants(&bad_ssrf).unwrap_err().0,
            "INV_EGR_SSRF_BLOCKED"
        );

        let mut bad_cred = egr::SandboxEgressGateway::initial();
        bad_cred.host_class = egr::HostClass::AllowedHost;
        bad_cred.cred_binding = egr::CredBinding::UnboundOrRevoked;
        bad_cred.proxy_phase = egr::ProxyPhase::CredReady;
        assert_eq!(
            egr::check_state_invariants(&bad_cred).unwrap_err().0,
            "INV_EGR_HOST_BOUND_CREDENTIAL"
        );

        let mut leak = egr::SandboxEgressGateway::initial();
        leak.sandbox_saw_raw_secret = true;
        assert_eq!(
            egr::check_state_invariants(&leak).unwrap_err().0,
            "INV_EGR_ZERO_SECRET_IN_SANDBOX"
        );

        // WorkerVaultChannel anti-vacuity: Admitted on Unsupported + LimitedIpWhitelist MUST trip!
        let mut bad_wvc = wvc::WorkerVaultChannel::initial();
        bad_wvc.phase = wvc::ChannelPhase::Active;
        bad_wvc.vault_sealed = true;
        bad_wvc.key_epoch = 1;
        bad_wvc.enforcement = wvc::EnforcementTier::EnforcedHost;
        bad_wvc.admitted_policy = wvc::RequestedPolicy::LimitedIpWhitelist;
        bad_wvc.last_verdict = wvc::RequestVerdict::Admitted;
        assert_eq!(
            wvc::check_state_invariants(&bad_wvc).unwrap_err().0,
            "INV_WVC_FAIL_CLOSED_ENFORCEMENT"
        );

        // WorkerVaultChannel anti-vacuity: Admitted while Revoked MUST trip!
        let mut bad_rev = wvc::WorkerVaultChannel::initial();
        bad_rev.phase = wvc::ChannelPhase::Revoked;
        bad_rev.revoked_rank = 1;
        bad_rev.key_epoch = 1;
        bad_rev.last_verdict = wvc::RequestVerdict::Admitted;
        assert!(wvc::check_state_invariants(&bad_rev).is_err());
    }
}
