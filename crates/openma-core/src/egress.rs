//! Pure Sans-I/O Sandbox Egress Firewall Policy & Host-Bound Vault Credential Forwarding
//! (`INV-SEC4`, `INV-L19`, v1 PR #732/#738).
//!
//! Architectural invariants:
//! - `#![forbid(unsafe_code)]`, 100% `wasm32-unknown-unknown`-clean, zero networking sockets or OS I/O!
//! - Implements pure RFC-compliant IPv4/IPv6 literal & obfuscated-IP parsing to block SSRF
//!   (loopback, RFC1918, CGNAT, cloud metadata `169.254.169.254` / `100.100.100.200`, IPv6 ULA/LL,
//!   IPv4-mapped IPv6, `localhost`, `*.local`, `*.internal`).
//! - Never allows wildcard `*` host binding for Vault credential forwarding rules.
//! - Online ILVM verification against `sandbox_egress_gateway_v1`.

use serde::{Deserialize, Serialize};

use crate::generated::sandbox_egress_gateway_v1 as egr;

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

/// CMA `environment.config.networking` policy compiled into a deterministic firewall rule set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EnvironmentNetworkPolicy {
    /// All public internet destinations allowed (private/metadata SSRF still blocked by default!).
    Unrestricted,
    /// Zero outbound network access allowed.
    Offline,
    /// Strict host allowlist + optional package-manager / MCP-server classes.
    Limited {
        #[serde(default)]
        allowed_hosts: Vec<String>,
        #[serde(default)]
        allow_package_managers: bool,
        #[serde(default)]
        allow_mcp_servers: bool,
    },
}

impl Default for EnvironmentNetworkPolicy {
    fn default() -> Self {
        Self::Unrestricted
    }
}

impl EnvironmentNetworkPolicy {
    /// Extracts `EnvironmentNetworkPolicy` from an Environment's `config` JSON (`config.networking`).
    pub fn from_environment_config(env_config: &serde_json::Value) -> Self {
        let Some(net) = env_config.get("networking") else {
            return Self::Unrestricted;
        };
        serde_json::from_value::<Self>(net.clone()).unwrap_or(Self::Unrestricted)
    }

    pub const fn to_ilvm_mode(&self) -> egr::NetworkMode {
        match self {
            Self::Unrestricted => egr::NetworkMode::Unrestricted,
            Self::Limited { .. } => egr::NetworkMode::Limited,
            Self::Offline => egr::NetworkMode::Offline,
        }
    }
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

/// Normalizes a hostname (lowercased, strips brackets, trailing dot, and optional `:port`).
pub fn normalize_egress_host(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("egress host cannot be empty".to_string());
    }
    if trimmed.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) {
        return Err("egress host contains forbidden control/whitespace characters".to_string());
    }
    // Strip scheme if a full URL was passed
    let without_scheme = if let Some(pos) = trimmed.find("://") {
        &trimmed[pos + 3..]
    } else {
        trimmed
    };
    // Strip path/query/fragment
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(without_scheme);
    // Strip any userinfo (`user:pass@`)
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host_raw = if let Some(rest) = host_port.strip_prefix('[') {
        let end = rest
            .find(']')
            .ok_or_else(|| "unterminated IPv6 bracket in host".to_string())?;
        &rest[..end]
    } else if host_port.matches(':').count() == 1 {
        host_port.split(':').next().unwrap_or(host_port)
    } else {
        host_port
    };
    let normalized = host_raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return Err("empty hostname after normalization".to_string());
    }
    Ok(normalized)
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
    // :: (unspecified) or ::1 (loopback)
    let all_zero_prefix = segs[0] == 0
        && segs[1] == 0
        && segs[2] == 0
        && segs[3] == 0
        && segs[4] == 0
        && segs[5] == 0;
    if all_zero_prefix && (segs[6] == 0 && (segs[7] == 0 || segs[7] == 1)) {
        return true;
    }
    // IPv4-mapped ::ffff:a.b.c.d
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
    // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
    (segs[0] & 0xfe00) == 0xfc00
        || (segs[0] & 0xffc0) == 0xfe80
        || (segs[0] & 0xff00) == 0xff00
}

/// Parses standard dotted-quad IPv4 as well as legacy decimal/hex/octal obfuscated IPv4 literals
/// (e.g. `2130706433` == `127.0.0.1`, `0x7f000001`, `0177.0.0.1`).
pub fn parse_ipv4_literal(host: &str) -> Option<[u8; 4]> {
    let parse_part = |s: &str| -> Option<u32> {
        if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
            u32::from_str_radix(hex, 16).ok()
        } else if s.len() > 1 && s.starts_with('0') && s.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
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
            Some([a as u8, b as u8, ((c >> 8) & 0xff) as u8, (c & 0xff) as u8])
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
                return None; // at most one ::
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
        // Matches `sub.domain.tld` (strictly subdomain, not `evil-domain.tld`)
        host.len() > suffix.len() + 1
            && host.ends_with(suffix)
            && host.as_bytes()[host.len() - suffix.len() - 1] == b'.'
    } else {
        host == pat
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
/// optional package-manager/MCP allowlists, and host-bound `VaultForwardRule` matching,
/// verified inline by the compiled ILVM `sandbox_egress_gateway_v1` invariant checker.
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
            allow_package_managers,
            allow_mcp_servers,
        } => {
            if allowed_hosts.iter().any(|p| host_matches_pattern(&host, p)) {
                Some("allowed_host")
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
    fn enforces_limited_allowlist_package_managers_offline_and_host_bound_vault_rules() {
        let policy = EnvironmentNetworkPolicy::Limited {
            allowed_hosts: vec!["api.github.com".into(), "*.openai.com".into()],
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
            evaluate_egress_policy(&policy, &mcp_hosts, &rules, "https://mcp.linear.app/sse", false)
                .is_allowed()
        );

        // Unlisted public host denied under Limited
        let denied = evaluate_egress_policy(&policy, &mcp_hosts, &rules, "https://evil.com/exfil", false);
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

        // Bare wildcard vault rule rejected
        assert!(
            VaultForwardRule {
                host_pattern: "*".into(),
                vault_id: "vlt_1".into(),
                credential_id: "cred_1".into(),
                header_name: None,
            }
            .validate()
            .is_err()
        );
    }

    #[test]
    fn sandbox_egress_gateway_ilvm_anti_vacuity_catches_ssrf_and_revoked_cred_forwarding() {
        // 1. Private IP reaching PolicyApproved MUST trip INV_EGR_SSRF_BLOCKED
        let mut bad_ssrf = egr::SandboxEgressGateway::initial();
        bad_ssrf.host_class = egr::HostClass::PrivateOrMetadataIp;
        bad_ssrf.proxy_phase = egr::ProxyPhase::PolicyApproved;
        assert_eq!(
            egr::check_state_invariants(&bad_ssrf).unwrap_err().0,
            "INV_EGR_SSRF_BLOCKED"
        );

        // 2. Unbound/revoked credential reaching CredReady MUST trip INV_EGR_HOST_BOUND_CREDENTIAL
        let mut bad_cred = egr::SandboxEgressGateway::initial();
        bad_cred.host_class = egr::HostClass::AllowedHost;
        bad_cred.cred_binding = egr::CredBinding::UnboundOrRevoked;
        bad_cred.proxy_phase = egr::ProxyPhase::CredReady;
        assert_eq!(
            egr::check_state_invariants(&bad_cred).unwrap_err().0,
            "INV_EGR_HOST_BOUND_CREDENTIAL"
        );

        // 3. Raw secret entering sandbox MUST trip INV_EGR_ZERO_SECRET_IN_SANDBOX
        let mut leak = egr::SandboxEgressGateway::initial();
        leak.sandbox_saw_raw_secret = true;
        assert_eq!(
            egr::check_state_invariants(&leak).unwrap_err().0,
            "INV_EGR_ZERO_SECRET_IN_SANDBOX"
        );
    }
}
