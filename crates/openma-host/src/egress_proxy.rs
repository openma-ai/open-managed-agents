//! Ring 3 Hardened Host-Side Sandbox Egress Firewall & Vault Credential Forwarding Proxy
//! (`INV-SEC4`, `INV-L19`, `INV-SEC7`, v1 PR #732/#738).
//!
//! Runs strictly on the host side (never inside the sandbox):
//! - Drives every outbound decision through ILVM `sandbox_egress_gateway_v1_tokio` (`FailFast`)
//! - Strict canonical URL parsing (`parse_canonical_egress_url`) rejecting backslashes `\`,
//!   userinfo `@`, and non-http(s) schemes, reconstructing the URL before passing to `reqwest`
//!   so parser-differential SSRF / Vault credential exfiltration is impossible
//! - Mandatory constant-time per-session proxy authentication (`Proxy-Authorization` /
//!   `X-OpenMA-Egress-Token`) across ALL channels (HTTP proxy, `CONNECT`, and `/_openma_egress/forward`)
//! - Enforces `EnvironmentNetworkPolicy` (`Unrestricted | Limited | Offline`) + public IP/CIDR
//!   whitelists + live DNS SSRF pinning (checks EVERY resolved IP against `is_forbidden_ipv4`/
//!   `is_forbidden_ipv6` and dials verified IPs directly to defeat DNS rebinding)
//! - Injects host-bound Vault credentials via `VaultService::resolve_http_headers` strictly on
//!   validated **HTTPS** outbound hops (rejecting plaintext `http://` injection and pre-signed
//!   AWS SigV4 / OAuth1 requests) and scrubs any echoed secret values from upstream response headers
//! - Forbids automatic HTTP redirects (`reqwest::redirect::Policy::none()`), enforces `CONNECT`
//!   port allowlists (default `[443]`), bounded chunked/response streaming (anti-OOM), header read
//!   timeouts (anti-Slowloris), request-smuggling guards, and bounded concurrency

use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use openma_core::egress::{
    EgressEvaluationResult, EnvironmentNetworkPolicy, VaultForwardRule, evaluate_egress_policy,
    is_already_signed_request, is_forbidden_ipv4, is_forbidden_ipv6, parse_authority_host_and_port,
    parse_canonical_egress_url, scrub_secret_values_from_headers,
};
use openma_core::generated::sandbox_egress_gateway_v1 as egr;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;

use crate::auth::{base64url_decode, constant_time_eq};
use crate::generated::sandbox_egress_gateway_v1_tokio as egr_tokio;
use crate::vault::VaultService;

const MAX_HTTP_HEADER_BYTES: usize = 32 * 1024;
const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_MAX_CONCURRENT_CONNECTIONS: usize = 128;

/// Immutable configuration for a per-session / per-environment host-side Egress Proxy.
#[derive(Clone)]
pub struct EgressProxyConfig {
    pub workspace_id: String,
    pub policy: EnvironmentNetworkPolicy,
    pub mcp_hosts: Vec<String>,
    pub vault_forward_rules: Vec<VaultForwardRule>,
    pub vault: Option<Arc<VaultService>>,
    /// Per-session opaque proxy token required on ALL proxy channels (`Proxy-Authorization` on
    /// HTTP/`CONNECT` and `X-OpenMA-Egress-Token` on `/_openma_egress/forward`).
    /// This token NEVER contains any Vault secret.
    pub proxy_token: String,
    /// Bind host IP (default `"127.0.0.1"`; can be set to an isolated Docker bridge IP via
    /// `OPENMA_EGRESS_BIND_HOST` when containers run inside an `--internal` isolated network).
    pub bind_host: String,
    /// Allowed destination ports for `CONNECT` tunnels (default `[443]`).
    pub allowed_connect_ports: Vec<u16>,
    /// Maximum upstream response body bytes buffered before aborting with `502 response_too_large`.
    pub max_response_bytes: usize,
    pub header_read_timeout: Duration,
    pub upstream_timeout: Duration,
    pub max_concurrent_connections: usize,
    /// Strictly for local integration tests targeting `127.0.0.1` mock upstream servers.
    /// Production code MUST always leave this `false`.
    pub allow_loopback_for_test: bool,
}

impl EgressProxyConfig {
    pub fn new(workspace_id: impl Into<String>, policy: EnvironmentNetworkPolicy) -> Self {
        let mut raw_tok = [0u8; 16];
        let _ = getrandom::getrandom(&mut raw_tok);
        let mut token = String::from("oma_egress_");
        for b in raw_tok {
            use std::fmt::Write;
            let _ = write!(&mut token, "{b:02x}");
        }
        let bind_host = std::env::var("OPENMA_EGRESS_BIND_HOST")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "127.0.0.1".to_string());
        Self {
            workspace_id: workspace_id.into(),
            policy,
            mcp_hosts: Vec::new(),
            vault_forward_rules: Vec::new(),
            vault: None,
            proxy_token: token,
            bind_host,
            allowed_connect_ports: vec![443],
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
            header_read_timeout: DEFAULT_HEADER_READ_TIMEOUT,
            upstream_timeout: DEFAULT_UPSTREAM_TIMEOUT,
            max_concurrent_connections: DEFAULT_MAX_CONCURRENT_CONNECTIONS,
            allow_loopback_for_test: false,
        }
    }

    pub fn with_vault(mut self, vault: Arc<VaultService>) -> Self {
        self.vault = Some(vault);
        self
    }

    pub fn with_vault_forward_rules(mut self, rules: Vec<VaultForwardRule>) -> Self {
        self.vault_forward_rules = rules;
        self
    }

    pub fn with_mcp_hosts(mut self, hosts: Vec<String>) -> Self {
        self.mcp_hosts = hosts;
        self
    }

    pub fn with_bind_host(mut self, bind_host: impl Into<String>) -> Self {
        self.bind_host = bind_host.into();
        self
    }

    pub fn with_allowed_connect_ports(mut self, ports: Vec<u16>) -> Self {
        self.allowed_connect_ports = ports;
        self
    }

    pub fn with_max_response_bytes(mut self, max_bytes: usize) -> Self {
        self.max_response_bytes = max_bytes.max(1024);
        self
    }
}

/// Live atomic telemetry counters for auditing Egress Firewall enforcement.
#[derive(Debug, Default)]
pub struct EgressProxyMetrics {
    pub allowed_requests: AtomicU64,
    pub denied_requests: AtomicU64,
    pub auth_rejected: AtomicU64,
    pub ssrf_blocked: AtomicU64,
    pub credentials_injected: AtomicU64,
    pub ambiguous_failures: AtomicU64,
}

/// Running host-side Egress Proxy instance bound to `<bind_host>:<port>`.
/// Automatically aborts its listener task on drop.
pub struct HostEgressProxy {
    bind_addr: SocketAddr,
    proxy_token: String,
    metrics: Arc<EgressProxyMetrics>,
    task: JoinHandle<()>,
}

impl Drop for HostEgressProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl HostEgressProxy {
    /// Binds a live host-side Egress Proxy on `<bind_host>:0` (ephemeral port).
    pub async fn start(config: EgressProxyConfig) -> Result<Self, String> {
        let listener = TcpListener::bind((config.bind_host.as_str(), 0))
            .await
            .map_err(|e| format!("failed to bind host egress proxy on {}: {e}", config.bind_host))?;
        let bind_addr = listener
            .local_addr()
            .map_err(|e| format!("failed to read egress proxy addr: {e}"))?;
        let proxy_token = config.proxy_token.clone();
        let metrics = Arc::new(EgressProxyMetrics::default());
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(config.upstream_timeout)
            .build()
            .map_err(|e| format!("failed to construct egress reqwest client: {e}"))?;
        let conn_semaphore = Arc::new(Semaphore::new(config.max_concurrent_connections.max(1)));

        let shared = Arc::new(ProxyRuntime {
            config,
            metrics: Arc::clone(&metrics),
            http,
        });

        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _peer)) = listener.accept().await else {
                    break;
                };
                let Ok(permit) = Arc::clone(&conn_semaphore).try_acquire_owned() else {
                    let (_, mut write_half) = stream.split();
                    write_error_response(
                        &mut write_half,
                        503,
                        "Service Unavailable",
                        "proxy_overloaded",
                        "host egress proxy concurrency limit reached",
                        None,
                    )
                    .await;
                    continue;
                };
                let rt = Arc::clone(&shared);
                tokio::spawn(async move {
                    let _permit = permit;
                    let _ = handle_connection(stream, rt).await;
                });
            }
        });

        Ok(Self {
            bind_addr,
            proxy_token,
            metrics,
            task,
        })
    }

    pub fn bind_addr(&self) -> SocketAddr {
        self.bind_addr
    }

    pub fn proxy_url(&self) -> String {
        format!("http://{}", self.bind_addr)
    }

    /// Authenticated proxy URL carrying the ephemeral per-session `proxy_token` (NEVER a Vault secret)
    /// so standard HTTP clients (`curl`, `git`, `python`, `node`, `go`) automatically send
    /// `Proxy-Authorization: Basic ...`.
    pub fn authenticated_proxy_url(&self) -> String {
        format!("http://openma:{}@{}", self.proxy_token, self.bind_addr)
    }

    pub fn proxy_token(&self) -> &str {
        &self.proxy_token
    }

    pub fn metrics(&self) -> &Arc<EgressProxyMetrics> {
        &self.metrics
    }

    /// Standard zero-secret environment variables injected into the sandbox (`INV-SEC4`).
    /// Contains ONLY the host proxy URL & ephemeral proxy session token — NEVER raw Vault secrets!
    pub fn sandbox_env_vars(&self) -> BTreeMap<String, String> {
        let auth_url = self.authenticated_proxy_url();
        let base_url = self.proxy_url();
        let mut env = BTreeMap::new();
        env.insert("HTTP_PROXY".to_string(), auth_url.clone());
        env.insert("HTTPS_PROXY".to_string(), auth_url.clone());
        env.insert("http_proxy".to_string(), auth_url.clone());
        env.insert("https_proxy".to_string(), auth_url);
        env.insert("NO_PROXY".to_string(), String::new());
        env.insert("no_proxy".to_string(), String::new());
        env.insert(
            "OPENMA_EGRESS_GATEWAY_URL".to_string(),
            format!("{base_url}/_openma_egress/forward"),
        );
        env.insert(
            "OPENMA_EGRESS_TOKEN".to_string(),
            self.proxy_token.clone(),
        );
        env
    }
}

/// Resolves exact non-wildcard hostnames from `EnvironmentNetworkPolicy::Limited` + MCP hosts
/// via host DNS, filters out any forbidden SSRF IPs, and returns canonical `/32` & `/128` CIDRs
/// for sandboxes that enforce native IP whitelists (E2B `allowOut`, Daytona `networkAllowList`,
/// Mabox egress CIDR rules).
pub async fn resolve_allowlist_public_cidrs(
    policy: &EnvironmentNetworkPolicy,
    mcp_hosts: &[String],
) -> Vec<String> {
    let EnvironmentNetworkPolicy::Limited {
        allowed_hosts,
        allow_package_managers,
        allow_mcp_servers,
        ..
    } = policy
    else {
        return Vec::new();
    };

    let mut hostnames = Vec::new();
    let mut push_exact = |raw: &str| {
        let norm = raw.trim().trim_end_matches('.').to_ascii_lowercase();
        if !norm.is_empty() && !norm.contains('*') && !hostnames.contains(&norm) {
            hostnames.push(norm);
        }
    };
    for h in allowed_hosts {
        push_exact(h);
    }
    if *allow_package_managers {
        for h in openma_core::egress::PACKAGE_MANAGER_HOSTS {
            push_exact(h);
        }
    }
    if *allow_mcp_servers {
        for h in mcp_hosts {
            push_exact(h);
        }
    }

    let mut cidrs = Vec::new();
    for host in hostnames {
        let Ok(Ok(addrs)) = tokio::time::timeout(
            Duration::from_secs(3),
            tokio::net::lookup_host((host.as_str(), 443)),
        )
        .await
        else {
            continue;
        };
        for addr in addrs {
            let ip = addr.ip();
            if is_forbidden_socket_ip(ip) {
                continue;
            }
            let cidr = match ip {
                IpAddr::V4(v4) => format!("{v4}/32"),
                IpAddr::V6(v6) => format!("{v6}/128"),
            };
            if !cidrs.contains(&cidr) {
                cidrs.push(cidr);
            }
        }
    }
    cidrs
}

struct ProxyRuntime {
    config: EgressProxyConfig,
    metrics: Arc<EgressProxyMetrics>,
    http: reqwest::Client,
}

fn is_forbidden_socket_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4.octets()),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6.segments()),
    }
}

/// Resolves `(host, port)` via host DNS and verifies EVERY returned IP address against SSRF rules
/// (blocking DNS rebinding before opening any socket). Returns ALL verified addresses so
/// dual-stack hosts (IPv6 + IPv4) fail over cleanly without a second DNS query.
async fn resolve_verified_socket_addrs(
    host: &str,
    port: u16,
    allow_loopback_for_test: bool,
) -> Result<Vec<SocketAddr>, (&'static str, String)> {
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| ("dns_resolution_failed", format!("DNS lookup failed for `{host}`: {e}")))?
        .collect();
    if addrs.is_empty() {
        return Err(("dns_resolution_empty", format!("no IP addresses for `{host}`")));
    }
    if !allow_loopback_for_test {
        for addr in &addrs {
            if is_forbidden_socket_ip(addr.ip()) {
                return Err((
                    "ssrf_dns_rebinding_blocked",
                    format!(
                        "resolved IP {} for `{host}` is forbidden (private/loopback/metadata)",
                        addr.ip()
                    ),
                ));
            }
        }
    }
    Ok(addrs)
}

/// Constant-time authentication check across `X-OpenMA-Egress-Token` and `Proxy-Authorization`
/// (`Basic base64(<user>:<proxy_token>)` or `Bearer <proxy_token>`).
fn verify_proxy_auth(headers: &[(String, String)], expected_token: &str) -> bool {
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("x-openma-egress-token")
            && constant_time_eq(v.trim().as_bytes(), expected_token.as_bytes())
        {
            return true;
        }
        if k.eq_ignore_ascii_case("proxy-authorization") {
            let trimmed = v.trim();
            if let Some(bearer) = trimmed
                .strip_prefix("Bearer ")
                .or_else(|| trimmed.strip_prefix("bearer "))
                && constant_time_eq(bearer.trim().as_bytes(), expected_token.as_bytes())
            {
                return true;
            }
            if let Some(b64) = trimmed
                .strip_prefix("Basic ")
                .or_else(|| trimmed.strip_prefix("basic "))
                && let Ok(decoded_bytes) = base64url_decode(b64.trim())
                && let Ok(decoded) = std::str::from_utf8(&decoded_bytes)
                && let Some((_, pass)) = decoded.split_once(':')
                && constant_time_eq(pass.as_bytes(), expected_token.as_bytes())
            {
                return true;
            }
        }
    }
    false
}

struct ParsedIncomingRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

async fn read_chunked_body(
    reader: &mut BufReader<tokio::net::tcp::ReadHalf<'_>>,
) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        let n = reader
            .read_line(&mut size_line)
            .await
            .map_err(|e| format!("read chunk size failed: {e}"))?;
        if n == 0 {
            return Err("unexpected EOF in chunked body".to_string());
        }
        let size_hex = size_line
            .trim()
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("invalid chunk size `{size_hex}`"))?;
        if chunk_len == 0 {
            // Drain trailing headers until empty line
            loop {
                let mut trailer = String::new();
                let tn = reader
                    .read_line(&mut trailer)
                    .await
                    .map_err(|e| format!("read chunk trailer failed: {e}"))?;
                if tn == 0 || trailer.trim_end_matches(['\r', '\n']).is_empty() {
                    break;
                }
            }
            break;
        }
        if out.len().saturating_add(chunk_len) > MAX_HTTP_BODY_BYTES {
            return Err("chunked request body exceeded safety limit".to_string());
        }
        let mut chunk = vec![0u8; chunk_len];
        reader
            .read_exact(&mut chunk)
            .await
            .map_err(|e| format!("read chunk data failed: {e}"))?;
        out.extend_from_slice(&chunk);
        let mut crlf = [0u8; 2];
        reader
            .read_exact(&mut crlf)
            .await
            .map_err(|e| format!("read chunk CRLF failed: {e}"))?;
        if crlf != *b"\r\n" {
            return Err("malformed chunk terminator (expected CRLF)".to_string());
        }
    }
    Ok(out)
}

async fn read_incoming_http_request(
    reader: &mut BufReader<tokio::net::tcp::ReadHalf<'_>>,
) -> Result<ParsedIncomingRequest, (&'static str, String)> {
    let mut request_line = String::new();
    let n = reader
        .read_line(&mut request_line)
        .await
        .map_err(|e| ("read_failed", format!("read request line failed: {e}")))?;
    if n == 0 {
        return Err(("connection_closed", "connection closed".to_string()));
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Err((
            "malformed_request_line",
            format!("malformed HTTP request line: `{}`", request_line.trim()),
        ));
    }
    let method = parts[0].to_ascii_uppercase();
    let target = parts[1].to_string();

    let mut headers = Vec::new();
    let mut total_hdr_bytes = n;
    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    loop {
        let mut line = String::new();
        let read = reader
            .read_line(&mut line)
            .await
            .map_err(|e| ("read_failed", format!("read header failed: {e}")))?;
        if read == 0 {
            break;
        }
        total_hdr_bytes += read;
        if total_hdr_bytes > MAX_HTTP_HEADER_BYTES {
            return Err((
                "headers_too_large",
                "HTTP headers exceeded safety limit".to_string(),
            ));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_string();
            let val = v.trim().to_string();
            if key.eq_ignore_ascii_case("content-length") {
                let parsed = val.parse::<usize>().map_err(|_| {
                    (
                        "invalid_content_length",
                        format!("malformed Content-Length `{val}`"),
                    )
                })?;
                if let Some(prev) = content_length
                    && prev != parsed
                {
                    return Err((
                        "conflicting_content_length",
                        "conflicting duplicate Content-Length headers rejected".to_string(),
                    ));
                }
                content_length = Some(parsed);
            } else if key.eq_ignore_ascii_case("transfer-encoding") {
                let te_lower = val.to_ascii_lowercase();
                if te_lower == "chunked" {
                    is_chunked = true;
                } else {
                    return Err((
                        "unsupported_transfer_encoding",
                        format!("unsupported Transfer-Encoding `{val}`"),
                    ));
                }
            }
            headers.push((key, val));
        }
    }

    // Anti-request-smuggling (CL.TE / TE.CL): forbid simultaneous Content-Length + Transfer-Encoding!
    if is_chunked && content_length.is_some() {
        return Err((
            "request_smuggling_blocked",
            "simultaneous Content-Length and Transfer-Encoding headers are forbidden".to_string(),
        ));
    }

    let body = if is_chunked {
        read_chunked_body(reader)
            .await
            .map_err(|msg| ("invalid_chunked_body", msg))?
    } else if let Some(cl) = content_length {
        if cl > MAX_HTTP_BODY_BYTES {
            return Err((
                "body_too_large",
                "request body exceeded safety limit".to_string(),
            ));
        }
        let mut buf = vec![0u8; cl];
        if cl > 0 {
            reader
                .read_exact(&mut buf)
                .await
                .map_err(|e| ("read_failed", format!("read body failed: {e}")))?;
        }
        buf
    } else {
        Vec::new()
    };

    Ok(ParsedIncomingRequest {
        method,
        target,
        headers,
        body,
    })
}

async fn write_error_response(
    writer: &mut tokio::net::tcp::WriteHalf<'_>,
    status: u16,
    reason: &str,
    deny_code: &str,
    message: &str,
    extra_header: Option<&str>,
) {
    let payload = serde_json::json!({
        "error": {
            "code": deny_code,
            "message": message,
        }
    })
    .to_string();
    let extra = extra_header
        .map(|h| format!("{h}\r\n"))
        .unwrap_or_default();
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\n{extra}X-OpenMA-Egress-Denied: {deny_code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let _ = writer.write_all(resp.as_bytes()).await;
    let _ = writer.flush().await;
}

type UpstreamHttpResponse = (u16, Vec<(String, String)>, Vec<u8>);

struct EgressForwardPort<'a> {
    rt: &'a ProxyRuntime,
    host: String,
    port: u16,
    /// Strictly canonically reconstructed URL (`CanonicalEgressUrl.canonical_url`) — NEVER raw input!
    canonical_url: Option<String>,
    method: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    vault_rule: Option<VaultForwardRule>,
    resolved_addrs: Mutex<Vec<SocketAddr>>,
    injected_headers: Mutex<BTreeMap<String, String>>,
    upstream_response: Mutex<Option<UpstreamHttpResponse>>,
    deny_reason: Mutex<Option<(&'static str, String)>>,
}

impl<'a> egr_tokio::SandboxEgressGatewayAsyncPort for EgressForwardPort<'a> {
    async fn execute<'b>(
        &'b self,
        effect: egr::Effect,
        _state: &'b egr::SandboxEgressGateway,
    ) -> egr::EffectOutcome {
        match effect {
            egr::Effect::ResolveAndClassifyHost => {
                match resolve_verified_socket_addrs(
                    &self.host,
                    self.port,
                    self.rt.config.allow_loopback_for_test,
                )
                .await
                {
                    Ok(addrs) => {
                        *self.resolved_addrs.lock().unwrap_or_else(|e| e.into_inner()) = addrs;
                        egr::EffectOutcome::ResolveAndClassifyHostOk(true)
                    }
                    Err((code, msg)) => {
                        if code.contains("ssrf") {
                            self.rt.metrics.ssrf_blocked.fetch_add(1, Ordering::Relaxed);
                        }
                        *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some((code, msg));
                        egr::EffectOutcome::Rejected
                    }
                }
            }
            egr::Effect::ResolveVaultCredential => {
                let (Some(rule), Some(vault)) = (&self.vault_rule, &self.rt.config.vault) else {
                    *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) = Some((
                        "vault_unconfigured",
                        "VaultService not configured for credential forwarding".to_string(),
                    ));
                    return egr::EffectOutcome::Rejected;
                };
                match vault
                    .resolve_http_headers(
                        &self.rt.config.workspace_id,
                        &rule.vault_id,
                        &rule.credential_id,
                    )
                    .await
                {
                    Ok(mut hdrs) => {
                        if let Some(ref custom_hdr) = rule.header_name
                            && let Some(val) = hdrs.remove("Authorization")
                        {
                            hdrs.insert(custom_hdr.clone(), val);
                        }
                        *self
                            .injected_headers
                            .lock()
                            .unwrap_or_else(|e| e.into_inner()) = hdrs;
                        self.rt
                            .metrics
                            .credentials_injected
                            .fetch_add(1, Ordering::Relaxed);
                        egr::EffectOutcome::ResolveVaultCredentialOk(true)
                    }
                    Err(err) => {
                        *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(("vault_credential_revoked", err));
                        egr::EffectOutcome::Rejected
                    }
                }
            }
            egr::Effect::ForwardUpstreamRequest => {
                let Some(ref target_url) = self.canonical_url else {
                    // CONNECT tunnel handled directly after ILVM approval
                    return egr::EffectOutcome::ForwardUpstreamRequestOk(true);
                };
                let Ok(req_method) = reqwest::Method::from_bytes(self.method.as_bytes()) else {
                    *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) = Some((
                        "invalid_method",
                        format!("invalid HTTP method {}", self.method),
                    ));
                    return egr::EffectOutcome::Rejected;
                };
                // Pin all verified IPs resolved in ResolveAndClassifyHost to defeat TOCTOU DNS rebinding
                // while preserving dual-stack IPv4/IPv6 failover!
                let verified_addrs = self
                    .resolved_addrs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let pinned_client = if !verified_addrs.is_empty() {
                    match reqwest::Client::builder()
                        .no_proxy()
                        .redirect(reqwest::redirect::Policy::none())
                        .timeout(self.rt.config.upstream_timeout)
                        .resolve_to_addrs(&self.host, &verified_addrs)
                        .build()
                    {
                        Ok(c) => Some(c),
                        Err(e) => {
                            *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(("pinned_client_error", e.to_string()));
                            return egr::EffectOutcome::Rejected;
                        }
                    }
                } else {
                    None
                };
                let client = pinned_client.as_ref().unwrap_or(&self.rt.http);

                // Host-side Vault Credential Forwarding (`INV-SEC4`): load host-resolved auth first
                // so we strip any conflicting client-supplied header rather than appending duplicates.
                let injected = self
                    .injected_headers
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let injected_lower: Vec<String> =
                    injected.keys().map(|k| k.to_ascii_lowercase()).collect();

                let mut req_builder = client.request(req_method, target_url);
                for (k, v) in &self.headers {
                    let lower = k.to_ascii_lowercase();
                    if matches!(
                        lower.as_str(),
                        "host"
                            | "connection"
                            | "proxy-connection"
                            | "proxy-authorization"
                            | "keep-alive"
                            | "transfer-encoding"
                            | "content-length"
                            | "x-openma-egress-token"
                            | "x-openma-target-url"
                    ) || injected_lower.iter().any(|ik| ik == &lower)
                    {
                        continue;
                    }
                    req_builder = req_builder.header(k.as_str(), v.as_str());
                }
                for (k, v) in &injected {
                    req_builder = req_builder.header(k.as_str(), v.as_str());
                }
                if !self.body.is_empty() {
                    req_builder = req_builder.body(self.body.clone());
                }

                match req_builder.send().await {
                    Ok(mut resp) => {
                        let status = resp.status().as_u16();
                        let mut resp_headers = Vec::new();
                        for (k, v) in resp.headers() {
                            let name = k.as_str();
                            if name.eq_ignore_ascii_case("transfer-encoding")
                                || name.eq_ignore_ascii_case("connection")
                                || name.eq_ignore_ascii_case("content-length")
                            {
                                continue;
                            }
                            if let Ok(val) = v.to_str() {
                                // Prevent CRLF header injection from untrusted upstream
                                if !val.contains('\r') && !val.contains('\n') {
                                    resp_headers.push((name.to_string(), val.to_string()));
                                }
                            }
                        }
                        // Scrub any echoed raw Vault secrets from upstream response headers (`INV-SEC4`)!
                        scrub_secret_values_from_headers(&mut resp_headers, &injected);

                        // Stream response incrementally with hard memory cap to prevent OOM DoS!
                        let max_bytes = self.rt.config.max_response_bytes;
                        let mut body_buf = Vec::new();
                        loop {
                            match resp.chunk().await {
                                Ok(Some(chunk)) => {
                                    if body_buf.len().saturating_add(chunk.len()) > max_bytes {
                                        *self
                                            .deny_reason
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner()) = Some((
                                            "response_too_large",
                                            format!(
                                                "upstream response exceeded max_response_bytes ({max_bytes})"
                                            ),
                                        ));
                                        return egr::EffectOutcome::Rejected;
                                    }
                                    body_buf.extend_from_slice(&chunk);
                                }
                                Ok(None) => break,
                                Err(e) => {
                                    *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some(("upstream_read_ambiguous", e.to_string()));
                                    return egr::EffectOutcome::Ambiguous;
                                }
                            }
                        }

                        *self
                            .upstream_response
                            .lock()
                            .unwrap_or_else(|e| e.into_inner()) =
                            Some((status, resp_headers, body_buf));
                        egr::EffectOutcome::ForwardUpstreamRequestOk(true)
                    }
                    Err(e) if e.is_timeout() || e.is_connect() => {
                        *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(("upstream_ambiguous", e.to_string()));
                        egr::EffectOutcome::Ambiguous
                    }
                    Err(e) => {
                        *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(("upstream_error", e.to_string()));
                        egr::EffectOutcome::Rejected
                    }
                }
            }
            egr::Effect::ReconcileUpstreamProbe => {
                egr::EffectOutcome::ReconcileUpstreamProbeOk(true)
            }
        }
    }
}

async fn handle_connection(mut stream: TcpStream, rt: Arc<ProxyRuntime>) -> Result<(), String> {
    let (read_half, mut write_half) = stream.split();
    let mut reader = BufReader::new(read_half);
    let req = match tokio::time::timeout(
        rt.config.header_read_timeout,
        read_incoming_http_request(&mut reader),
    )
    .await
    {
        Ok(Ok(r)) => r,
        Ok(Err((code, msg))) => {
            if code != "connection_closed" {
                rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
                write_error_response(&mut write_half, 400, "Bad Request", code, &msg, None).await;
            }
            return Ok(());
        }
        Err(_) => {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            write_error_response(
                &mut write_half,
                408,
                "Request Timeout",
                "header_read_timeout",
                "timed out reading proxy request headers",
                None,
            )
            .await;
            return Ok(());
        }
    };

    // Mandatory constant-time per-session authentication across ALL channels (`INV-SEC4`, `INV-SEC7`)!
    let is_gateway_forward = req.target.starts_with("/_openma_egress/forward");
    if !verify_proxy_auth(&req.headers, &rt.config.proxy_token) {
        rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
        rt.metrics.auth_rejected.fetch_add(1, Ordering::Relaxed);
        if is_gateway_forward {
            write_error_response(
                &mut write_half,
                401,
                "Unauthorized",
                "invalid_egress_token",
                "missing or invalid X-OpenMA-Egress-Token",
                None,
            )
            .await;
        } else {
            write_error_response(
                &mut write_half,
                407,
                "Proxy Authentication Required",
                "proxy_auth_required",
                "missing or invalid Proxy-Authorization credentials",
                Some("Proxy-Authenticate: Basic realm=\"openma-egress\""),
            )
            .await;
        }
        return Ok(());
    }

    // Determine strictly parsed canonical target URL / authority:
    // 1. `CONNECT host:port` (HTTPS proxy tunnel)
    // 2. `/_openma_egress/forward` with `X-OpenMA-Target-URL` (zero-MITM host-authenticated forward)
    // 3. Standard HTTP proxy request (`GET http://host/path`)
    let is_connect = req.method == "CONNECT";
    let (canonical_url_opt, scheme, host, port) = if is_connect {
        let (h, p) = match parse_authority_host_and_port(&req.target, 443) {
            Ok(v) => v,
            Err(msg) => {
                rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
                write_error_response(
                    &mut write_half,
                    400,
                    "Bad Request",
                    "invalid_egress_host",
                    &msg,
                    None,
                )
                .await;
                return Ok(());
            }
        };
        let port_allowed = rt.config.allowed_connect_ports.contains(&p)
            || (rt.config.allow_loopback_for_test && rt.config.allowed_connect_ports == [443]);
        if !port_allowed {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            write_error_response(
                &mut write_half,
                403,
                "Forbidden",
                "connect_port_forbidden",
                &format!(
                    "CONNECT port {p} is not in allowed_connect_ports {:?}",
                    rt.config.allowed_connect_ports
                ),
                None,
            )
            .await;
            return Ok(());
        }
        (None, "https".to_string(), h, p)
    } else if is_gateway_forward {
        let Some(raw_target_url) = req
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("x-openma-target-url"))
            .map(|(_, v)| v.clone())
        else {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            write_error_response(
                &mut write_half,
                400,
                "Bad Request",
                "missing_target_url",
                "X-OpenMA-Target-URL header is required",
                None,
            )
            .await;
            return Ok(());
        };
        let parsed = match parse_canonical_egress_url(&raw_target_url) {
            Ok(u) => u,
            Err(msg) => {
                rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
                write_error_response(
                    &mut write_half,
                    400,
                    "Bad Request",
                    "invalid_egress_url",
                    &msg,
                    None,
                )
                .await;
                return Ok(());
            }
        };
        (Some(parsed.canonical_url), parsed.scheme, parsed.host, parsed.port)
    } else if req.target.starts_with("http://") || req.target.starts_with("https://") {
        let parsed = match parse_canonical_egress_url(&req.target) {
            Ok(u) => u,
            Err(msg) => {
                rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
                write_error_response(
                    &mut write_half,
                    400,
                    "Bad Request",
                    "invalid_egress_url",
                    &msg,
                    None,
                )
                .await;
                return Ok(());
            }
        };
        (Some(parsed.canonical_url), parsed.scheme, parsed.host, parsed.port)
    } else {
        rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
        write_error_response(
            &mut write_half,
            400,
            "Bad Request",
            "unsupported_proxy_request",
            "expected absolute proxy URL, CONNECT authority, or /_openma_egress/forward",
            None,
        )
        .await;
        return Ok(());
    };

    // Pure Ring 1 policy + SSRF + IP/CIDR + Vault-binding evaluation
    let eval = evaluate_egress_policy(
        &rt.config.policy,
        &rt.config.mcp_hosts,
        &rt.config.vault_forward_rules,
        &host,
        rt.config.allow_loopback_for_test,
    );

    let (host_class, matched_rule) = match eval {
        EgressEvaluationResult::Allow {
            vault_forward_rule, ..
        } => (egr::HostClass::AllowedHost, vault_forward_rule),
        EgressEvaluationResult::Deny { code, reason, .. } => {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            if code == "ssrf_blocked" {
                rt.metrics.ssrf_blocked.fetch_add(1, Ordering::Relaxed);
            }
            write_error_response(&mut write_half, 403, "Forbidden", &code, &reason, None).await;
            return Ok(());
        }
    };

    // CONNECT tunnels do not terminate TLS so Vault header injection applies to gateway/HTTP forwards.
    let effective_rule = if is_connect { None } else { matched_rule };

    // Security invariant (`INV-SEC4`): NEVER inject Vault credentials into plaintext `http://`
    // requests in production, and NEVER silently break pre-signed AWS SigV4 / OAuth1 requests!
    if effective_rule.is_some() {
        if !rt.config.allow_loopback_for_test && scheme != "https" {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            write_error_response(
                &mut write_half,
                403,
                "Forbidden",
                "plaintext_vault_injection_forbidden",
                "Vault credentials are strictly forbidden on plaintext http:// hops; use https://",
                None,
            )
            .await;
            return Ok(());
        }
        if let Some(ref canon_url) = canonical_url_opt
            && is_already_signed_request(&req.headers, canon_url)
        {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            write_error_response(
                &mut write_half,
                403,
                "Forbidden",
                "signed_request_forbidden",
                "refusing to inject Vault credentials onto an already-signed request (SigV4/OAuth1)",
                None,
            )
            .await;
            return Ok(());
        }
    }

    let cred_binding = if effective_rule.is_some() {
        egr::CredBinding::BoundActive
    } else {
        egr::CredBinding::NoCred
    };

    let mut machine = egr::Machine::new();
    let port_impl = EgressForwardPort {
        rt: &rt,
        host: host.clone(),
        port,
        canonical_url: canonical_url_opt,
        method: req.method,
        headers: req.headers,
        body: req.body,
        vault_rule: effective_rule,
        resolved_addrs: Mutex::new(Vec::new()),
        injected_headers: Mutex::new(BTreeMap::new()),
        upstream_response: Mutex::new(None),
        deny_reason: Mutex::new(None),
    };

    // Step 1: ILVM EvaluatePolicy + live DNS SSRF pinning
    let eval_out = egr_tokio::drive_tokio(
        &mut machine,
        egr::Input::StartEvaluatePolicy {
            mode: rt.config.policy.to_ilvm_mode(),
            target: host_class,
            binding: cred_binding,
        },
        &port_impl,
        8,
        egr::OnViolation::FailFast,
    )
    .await
    .map_err(|e| format!("ILVM egress policy error: {e}"))?;

    if !matches!(eval_out.finished, Some(Ok(()))) {
        rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
        let (code, msg) = port_impl
            .deny_reason
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or(("egress_denied", "egress policy rejected request".to_string()));
        write_error_response(&mut write_half, 403, "Forbidden", code, &msg, None).await;
        return Ok(());
    }

    // Step 2: ILVM Host-Bound Vault Credential Resolution (strictly host-side!)
    if cred_binding != egr::CredBinding::NoCred {
        let cred_out = egr_tokio::drive_tokio(
            &mut machine,
            egr::Input::StartResolveHostBoundCredential,
            &port_impl,
            8,
            egr::OnViolation::FailFast,
        )
        .await
        .map_err(|e| format!("ILVM egress cred error: {e}"))?;

        if !matches!(cred_out.finished, Some(Ok(()))) {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            let (code, msg) = port_impl
                .deny_reason
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .unwrap_or((
                    "vault_credential_denied",
                    "vault credential unavailable or revoked".to_string(),
                ));
            write_error_response(&mut write_half, 403, "Forbidden", code, &msg, None).await;
            return Ok(());
        }
    }

    // Step 3: ILVM Upstream Forward
    let fwd_out = egr_tokio::drive_tokio(
        &mut machine,
        egr::Input::StartForwardUpstream,
        &port_impl,
        8,
        egr::OnViolation::FailFast,
    )
    .await
    .map_err(|e| format!("ILVM egress forward error: {e}"))?;

    if !matches!(fwd_out.finished, Some(Ok(()))) {
        if machine.state.ambiguous_op {
            rt.metrics.ambiguous_failures.fetch_add(1, Ordering::Relaxed);
            let _ = egr_tokio::drive_tokio(
                &mut machine,
                egr::Input::StartReconcileAmbiguous,
                &port_impl,
                8,
                egr::OnViolation::FailFast,
            )
            .await;
            let (code, msg) = port_impl
                .deny_reason
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .unwrap_or(("upstream_ambiguous", "upstream timed out".to_string()));
            write_error_response(&mut write_half, 504, "Gateway Timeout", code, &msg, None).await;
        } else {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            let (code, msg) = port_impl
                .deny_reason
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .unwrap_or(("upstream_error", "upstream request rejected".to_string()));
            write_error_response(&mut write_half, 502, "Bad Gateway", code, &msg, None).await;
        }
        return Ok(());
    }

    rt.metrics.allowed_requests.fetch_add(1, Ordering::Relaxed);

    if is_connect {
        let verified_addrs = port_impl
            .resolved_addrs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if verified_addrs.is_empty() {
            write_error_response(
                &mut write_half,
                502,
                "Bad Gateway",
                "dns_missing",
                "verified upstream address missing",
                None,
            )
            .await;
            return Ok(());
        }
        let mut upstream_opt = None;
        let mut last_err = None;
        for addr in verified_addrs {
            match tokio::time::timeout(rt.config.upstream_timeout, TcpStream::connect(addr)).await {
                Ok(Ok(s)) => {
                    upstream_opt = Some(s);
                    break;
                }
                Ok(Err(e)) => {
                    last_err = Some((
                        502u16,
                        "Bad Gateway",
                        "connect_failed",
                        format!("upstream connect failed: {e}"),
                    ));
                }
                Err(_) => {
                    last_err = Some((
                        504u16,
                        "Gateway Timeout",
                        "connect_timeout",
                        "upstream connect timed out".to_string(),
                    ));
                }
            }
        }
        let Some(mut upstream) = upstream_opt else {
            let (status, reason, code, msg) = last_err.unwrap_or((
                502,
                "Bad Gateway",
                "connect_failed",
                "upstream connect failed".to_string(),
            ));
            write_error_response(&mut write_half, status, reason, code, &msg, None).await;
            return Ok(());
        };
        let _ = write_half
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await;
        let _ = write_half.flush().await;
        let (mut up_r, mut up_w) = upstream.split();
        let c2u = async {
            let _ = tokio::io::copy(&mut reader, &mut up_w).await;
            let _ = up_w.shutdown().await;
        };
        let u2c = async {
            let _ = tokio::io::copy(&mut up_r, &mut write_half).await;
            let _ = write_half.shutdown().await;
        };
        tokio::join!(c2u, u2c);
        return Ok(());
    }

    // Write HTTP upstream response back to sandbox (never echoes Vault secrets!)
    let maybe_resp = port_impl
        .upstream_response
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some((status, hdrs, body)) = maybe_resp {
        let mut head = format!("HTTP/1.1 {status} OK\r\n");
        for (k, v) in hdrs {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        head.push_str(&format!(
            "Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        ));
        let _ = write_half.write_all(head.as_bytes()).await;
        let _ = write_half.write_all(&body).await;
        let _ = write_half.flush().await;
    }
    Ok(())
}
