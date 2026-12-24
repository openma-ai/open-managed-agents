//! Fail-closed SSRF / DNS-pinning guard, per-call credential provider, and
//! untrusted-output framing / oversized-payload offload for Outer MCP Bond.
//!
//! Strictly self-contained inside `bonds/mcp` (zero lateral Bond dependencies, AX-5).

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const DEFAULT_MCP_MAX_INLINE_RESULT_BYTES: usize = 16 * 1024;
pub const DEFAULT_MCP_PREVIEW_CHARS: usize = 2048;

/// Security & budget policy governing outbound MCP HTTP/SSE/stdio transports.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpTransportPolicy {
    /// Allow `127.0.0.1` / `::1` / `localhost` endpoints (disabled by default in production;
    /// enable explicitly in local dev or tests).
    pub allow_loopback_for_testing: bool,
    /// Allow spawning local `stdio` MCP subprocesses (true for local host; disable on shared cloud pools).
    pub allow_stdio: bool,
    /// Optional host allowlist (empty = allow any public host not blocked by SSRF rules).
    pub allowed_hosts: Vec<String>,
    /// Default total budget for a single `tools/list` probe attempt (ms).
    pub default_list_timeout_ms: u64,
    /// Default timeout for a single `tools/call` invocation (ms).
    pub default_call_timeout_ms: u64,
    /// Max response body bytes read from a single HTTP/SSE/stdio response frame.
    pub max_response_bytes: usize,
    /// Upper bound on `tools/list` cursor pagination pages to prevent infinite loops.
    pub max_list_pages: usize,
}

impl Default for McpTransportPolicy {
    fn default() -> Self {
        Self {
            allow_loopback_for_testing: false,
            allow_stdio: true,
            allowed_hosts: Vec::new(),
            default_list_timeout_ms: 10_000,
            default_call_timeout_ms: 30_000,
            max_response_bytes: 512 * 1024,
            max_list_pages: 16,
        }
    }
}

impl McpTransportPolicy {
    /// Constructs policy from standard `OPENMA_MCP_*` environment flags.
    pub fn from_env() -> Self {
        let mut policy = Self::default();
        if let Ok(v) = std::env::var("OPENMA_MCP_ALLOW_LOOPBACK") {
            policy.allow_loopback_for_testing = matches!(v.as_str(), "1" | "true" | "TRUE" | "yes");
        }
        if let Ok(v) = std::env::var("OPENMA_MCP_ALLOW_STDIO") {
            policy.allow_stdio = !matches!(v.as_str(), "0" | "false" | "FALSE" | "no");
        }
        if let Ok(v) = std::env::var("OPENMA_MCP_ALLOWED_HOSTS") {
            policy.allowed_hosts = v
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
        }
        policy
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedMcpUrl {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub raw: String,
}

impl ParsedMcpUrl {
    /// Resolves a relative endpoint (such as Legacy SSE `event: endpoint` `/message?id=1`)
    /// against this base URL's origin.
    pub fn resolve_relative(&self, candidate: &str) -> Result<String, String> {
        let trimmed = candidate.trim();
        if trimmed.is_empty() {
            return Err("empty SSE endpoint path".to_string());
        }
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            return Ok(trimmed.to_string());
        }
        let origin = format!("{}://{}:{}", self.scheme, format_host_for_url(&self.host), self.port);
        if trimmed.starts_with('/') {
            Ok(format!("{origin}{trimmed}"))
        } else {
            Ok(format!("{origin}/{trimmed}"))
        }
    }
}

fn format_host_for_url(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

/// Validates URL scheme, authority, SSRF hostname/IP blocks, and optional `allowed_hosts`.
pub fn validate_mcp_url_static(
    raw_url: &str,
    policy: &McpTransportPolicy,
) -> Result<ParsedMcpUrl, String> {
    let trimmed = raw_url.trim();
    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or_else(|| "MCP URL must include scheme (`https://` or `http://`)".to_string())?;
    let scheme_l = scheme.to_ascii_lowercase();
    if scheme_l != "http" && scheme_l != "https" {
        return Err(format!(
            "MCP URL scheme `{scheme_l}` forbidden; only http/https allowed"
        ));
    }

    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("MCP URL missing host".to_string());
    }
    if authority.contains('@') {
        return Err("userinfo (`@`) in MCP URL authority is forbidden".to_string());
    }

    let default_port = if scheme_l == "https" { 443 } else { 80 };
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let (ip_part, after) = bracketed
            .split_once(']')
            .ok_or_else(|| "unterminated IPv6 literal in MCP URL".to_string())?;
        let port = if let Some(p_str) = after.strip_prefix(':') {
            p_str
                .parse::<u16>()
                .map_err(|_| format!("invalid port `{p_str}`"))?
        } else if after.is_empty() {
            default_port
        } else {
            return Err("invalid authority after IPv6 bracket".to_string());
        };
        (ip_part.to_ascii_lowercase(), port)
    } else if let Some((h, p_str)) = authority.rsplit_once(':') {
        let port = p_str
            .parse::<u16>()
            .map_err(|_| format!("invalid port `{p_str}`"))?;
        (h.to_ascii_lowercase(), port)
    } else {
        (authority.to_ascii_lowercase(), default_port)
    };

    if host.is_empty() {
        return Err("empty MCP host".to_string());
    }

    if let Ok(ip) = host.parse::<IpAddr>() {
        check_mcp_ip_allowed(ip, policy)?;
    } else if !policy.allow_loopback_for_testing && is_forbidden_hostname(&host) {
        return Err(format!("SSRF blocked internal MCP hostname `{host}`"));
    }

    if !policy.allowed_hosts.is_empty() && !host_matches_allowlist(&host, &policy.allowed_hosts) {
        return Err(format!(
            "MCP host `{host}` denied by allowed_hosts policy ({:?})",
            policy.allowed_hosts
        ));
    }

    Ok(ParsedMcpUrl {
        scheme: scheme_l,
        host,
        port,
        raw: trimmed.to_string(),
    })
}

/// Resolves DNS and validates EVERY resolved IP address before pinning them into `reqwest`,
/// preventing DNS rebinding SSRF attacks.
pub async fn validate_and_pin_mcp_url(
    raw_url: &str,
    policy: &McpTransportPolicy,
) -> Result<(ParsedMcpUrl, Vec<SocketAddr>), String> {
    let parsed = validate_mcp_url_static(raw_url, policy)?;
    if let Ok(ip) = parsed.host.parse::<IpAddr>() {
        check_mcp_ip_allowed(ip, policy)?;
        return Ok((parsed.clone(), vec![SocketAddr::new(ip, parsed.port)]));
    }

    let resolved: Vec<SocketAddr> = tokio::net::lookup_host((parsed.host.as_str(), parsed.port))
        .await
        .map_err(|e| format!("DNS resolution failed for `{}`: {e}", parsed.host))?
        .collect();
    if resolved.is_empty() {
        return Err(format!("DNS returned zero addresses for `{}`", parsed.host));
    }
    for addr in &resolved {
        check_mcp_ip_allowed(addr.ip(), policy)?;
    }
    Ok((parsed, resolved))
}

pub fn check_mcp_ip_allowed(ip: IpAddr, policy: &McpTransportPolicy) -> Result<(), String> {
    if policy.allow_loopback_for_testing && ip.is_loopback() {
        return Ok(());
    }
    let forbidden = match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6),
    };
    if forbidden {
        return Err(format!("SSRF blocked non-public MCP IP address `{ip}`"));
    }
    Ok(())
}

fn is_forbidden_hostname(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host == "metadata.google.internal"
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (a == 100 && (64..=127).contains(&b))
        || a == 0
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_forbidden_ipv4(mapped);
    }
    let seg0 = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (seg0 & 0xfe00) == 0xfc00
        || (seg0 & 0xffc0) == 0xfe80
}

fn host_matches_allowlist(host: &str, allowed_hosts: &[String]) -> bool {
    for pattern in allowed_hosts {
        let p = pattern.trim().to_ascii_lowercase();
        if p == "*" {
            return true;
        }
        if let Some(suffix) = p.strip_prefix("*.") {
            if host == suffix || host.ends_with(&format!(".{suffix}")) {
                return true;
            }
        } else if host == p {
            return true;
        }
    }
    false
}

/// On-demand per-server MCP credential resolution (lives strictly in worker memory;
/// supports static headers, env-var indirection, and pluggable Vault / OAuth refreshers).
#[async_trait]
pub trait McpCredentialProvider: Send + Sync {
    async fn resolve_headers(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
    ) -> Result<BTreeMap<String, String>, String>;
}

/// Default credential provider resolving inline `headers`, `bearer_env` (Bearer token from env),
/// and `header_envs` (`{ "X-Api-Key": "MY_ENV_VAR" }`) without persisting raw secrets in DB rows.
#[derive(Debug, Default)]
pub struct EnvAndConfigCredentialProvider;

impl EnvAndConfigCredentialProvider {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl McpCredentialProvider for EnvAndConfigCredentialProvider {
    async fn resolve_headers(
        &self,
        _server_name: &str,
        transport_config: &serde_json::Value,
    ) -> Result<BTreeMap<String, String>, String> {
        let mut headers = BTreeMap::new();
        if let Some(obj) = transport_config.get("headers").and_then(|v| v.as_object()) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    headers.insert(k.clone(), s.to_string());
                }
            }
        }
        if let Some(env_map) = transport_config
            .get("header_envs")
            .and_then(|v| v.as_object())
        {
            for (header_name, env_key_val) in env_map {
                let Some(env_key) = env_key_val.as_str() else {
                    continue;
                };
                let secret = std::env::var(env_key).map_err(|_| {
                    format!("missing MCP credential environment variable `{env_key}` for header `{header_name}`")
                })?;
                headers.insert(header_name.clone(), secret);
            }
        }
        if let Some(bearer_env) = transport_config
            .get("bearer_env")
            .or_else(|| transport_config.get("auth_env"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            let token = std::env::var(bearer_env).map_err(|_| {
                format!("missing MCP bearer credential environment variable `{bearer_env}`")
            })?;
            headers.insert("Authorization".to_string(), format!("Bearer {token}"));
        }
        Ok(headers)
    }
}

/// Static per-server header map provider (ideal for Vault adapters and integration tests).
#[derive(Debug, Default)]
pub struct StaticHeaderCredentialProvider {
    per_server: BTreeMap<String, BTreeMap<String, String>>,
}

impl StaticHeaderCredentialProvider {
    pub fn new(per_server: BTreeMap<String, BTreeMap<String, String>>) -> Self {
        Self { per_server }
    }
}

#[async_trait]
impl McpCredentialProvider for StaticHeaderCredentialProvider {
    async fn resolve_headers(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
    ) -> Result<BTreeMap<String, String>, String> {
        let mut headers = EnvAndConfigCredentialProvider::new()
            .resolve_headers(server_name, transport_config)
            .await?;
        if let Some(extra) = self.per_server.get(server_name) {
            for (k, v) in extra {
                headers.insert(k.clone(), v.clone());
            }
        }
        Ok(headers)
    }
}

/// Bounded & untrusted-tagged MCP tool result ready for durable EventLog persistence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundedMcpOutput {
    pub output: serde_json::Value,
    pub untrusted_source: String,
    pub truncated: bool,
    pub total_bytes: usize,
    pub sha256: String,
    pub spill_path: Option<String>,
}

/// Bounds oversized MCP tool outputs before writing to the hot `session_events` table.
/// - Payloads `<= max_inline_bytes` are kept lossless alongside `untrusted_source` metadata.
/// - Payloads `> max_inline_bytes` are replaced with a deterministic SHA-256 truncation pointer
///   (and optionally spilled to `spill_dir/{sha256}.json` so the agent can inspect chunks on demand).
pub fn frame_and_bound_mcp_output(
    server_name: &str,
    tool_name: &str,
    raw_output: serde_json::Value,
    max_inline_bytes: usize,
    spill_dir: Option<&Path>,
) -> BoundedMcpOutput {
    let serialized = serde_json::to_string(&raw_output).unwrap_or_else(|_| "null".to_string());
    let total_bytes = serialized.len();
    let sha256 = sha256_hex(&serialized);
    let untrusted_source = format!("mcp:{server_name}:{tool_name}");

    if total_bytes <= max_inline_bytes {
        return BoundedMcpOutput {
            output: raw_output,
            untrusted_source,
            truncated: false,
            total_bytes,
            sha256,
            spill_path: None,
        };
    }

    let spill_path: Option<String> = spill_dir.and_then(|dir| {
        if std::fs::create_dir_all(dir).is_err() {
            return None;
        }
        let file_path: PathBuf = dir.join(format!("mcp_out_{sha256}.json"));
        std::fs::write(&file_path, serialized.as_bytes())
            .ok()
            .map(|_| file_path.to_string_lossy().to_string())
    });

    let preview: String = serialized.chars().take(DEFAULT_MCP_PREVIEW_CHARS).collect();
    let bounded_json = serde_json::json!({
        "truncated": true,
        "untrusted_source": untrusted_source,
        "total_bytes": total_bytes,
        "max_inline_bytes": max_inline_bytes,
        "sha256": sha256,
        "spill_path": spill_path,
        "preview": preview,
        "notice": "MCP tool output exceeded inline EventLog threshold and was safely truncated/offloaded."
    });

    BoundedMcpOutput {
        output: bounded_json,
        untrusted_source,
        truncated: true,
        total_bytes,
        sha256,
        spill_path,
    }
}

fn sha256_hex(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    hex::encode(hasher.finalize())
}
