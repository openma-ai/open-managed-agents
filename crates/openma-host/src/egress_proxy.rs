//! Ring 3 Host-Side Sandbox Egress Firewall & Vault Credential Forwarding Proxy
//! (`INV-SEC4`, `INV-L19`, v1 PR #732/#738).
//!
//! Runs strictly on the host side (never inside the sandbox):
//! - Drives every outbound decision through ILVM `sandbox_egress_gateway_v1_tokio` (`FailFast`)
//! - Enforces `EnvironmentNetworkPolicy` (`Unrestricted | Limited | Offline`) + live DNS SSRF
//!   pinning (checks every resolved IP against `is_forbidden_ipv4`/`is_forbidden_ipv6` and dials
//!   the verified IP directly to defeat DNS rebinding)
//! - Injects host-bound Vault credentials via `VaultService::resolve_http_headers` strictly on
//!   validated outbound hops (`Authorization` / custom headers NEVER enter the sandbox!)
//! - Forbids automatic HTTP redirects (`reqwest::redirect::Policy::none()`) so injected Vault
//!   credentials can never be bounced to an unlisted redirect host
//! - Supports HTTP Forward Proxy (`HTTP_PROXY`), `CONNECT` tunnels (`HTTPS_PROXY`), and zero-MITM
//!   host-authenticated HTTPS forwarding (`/_openma_egress/forward` + `X-OpenMA-Target-URL`)

use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use openma_core::egress::{
    EgressEvaluationResult, EnvironmentNetworkPolicy, VaultForwardRule, evaluate_egress_policy,
    is_forbidden_ipv4, is_forbidden_ipv6, normalize_egress_host,
};
use openma_core::generated::sandbox_egress_gateway_v1 as egr;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

use crate::generated::sandbox_egress_gateway_v1_tokio as egr_tokio;
use crate::vault::VaultService;

const MAX_HTTP_HEADER_BYTES: usize = 32 * 1024;
const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT: Duration = Duration::from_secs(30);

/// Immutable configuration for a per-session / per-environment host-side Egress Proxy.
#[derive(Clone)]
pub struct EgressProxyConfig {
    pub workspace_id: String,
    pub policy: EnvironmentNetworkPolicy,
    pub mcp_hosts: Vec<String>,
    pub vault_forward_rules: Vec<VaultForwardRule>,
    pub vault: Option<Arc<VaultService>>,
    /// Per-session opaque proxy token required on `/_openma_egress/forward` (and optional on proxy requests).
    /// This token NEVER contains any Vault secret.
    pub proxy_token: String,
    pub upstream_timeout: Duration,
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
        Self {
            workspace_id: workspace_id.into(),
            policy,
            mcp_hosts: Vec::new(),
            vault_forward_rules: Vec::new(),
            vault: None,
            proxy_token: token,
            upstream_timeout: DEFAULT_UPSTREAM_TIMEOUT,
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
}

/// Live atomic telemetry counters for auditing Egress Firewall enforcement.
#[derive(Debug, Default)]
pub struct EgressProxyMetrics {
    pub allowed_requests: AtomicU64,
    pub denied_requests: AtomicU64,
    pub ssrf_blocked: AtomicU64,
    pub credentials_injected: AtomicU64,
    pub ambiguous_failures: AtomicU64,
}

/// Running host-side Egress Proxy instance bound to `127.0.0.1:<port>`.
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
    /// Binds a live host-side Egress Proxy on `127.0.0.1:0` (ephemeral loopback port).
    pub async fn start(config: EgressProxyConfig) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("failed to bind host egress proxy: {e}"))?;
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

        let shared = Arc::new(ProxyRuntime {
            config,
            metrics: Arc::clone(&metrics),
            http,
        });

        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _peer)) = listener.accept().await else {
                    break;
                };
                let rt = Arc::clone(&shared);
                tokio::spawn(async move {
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

    pub fn proxy_token(&self) -> &str {
        &self.proxy_token
    }

    pub fn metrics(&self) -> &Arc<EgressProxyMetrics> {
        &self.metrics
    }

    /// Standard zero-secret environment variables injected into the sandbox (`INV-SEC4`).
    /// Contains ONLY the host loopback proxy URL & ephemeral proxy session token — NEVER raw Vault secrets!
    pub fn sandbox_env_vars(&self) -> BTreeMap<String, String> {
        let url = self.proxy_url();
        let mut env = BTreeMap::new();
        env.insert("HTTP_PROXY".to_string(), url.clone());
        env.insert("HTTPS_PROXY".to_string(), url.clone());
        env.insert("http_proxy".to_string(), url.clone());
        env.insert("https_proxy".to_string(), url.clone());
        env.insert("NO_PROXY".to_string(), String::new());
        env.insert("no_proxy".to_string(), String::new());
        env.insert(
            "OPENMA_EGRESS_GATEWAY_URL".to_string(),
            format!("{url}/_openma_egress/forward"),
        );
        env.insert(
            "OPENMA_EGRESS_TOKEN".to_string(),
            self.proxy_token.clone(),
        );
        env
    }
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

struct ParsedIncomingRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

async fn read_incoming_http_request(
    reader: &mut BufReader<tokio::net::tcp::ReadHalf<'_>>,
) -> Result<ParsedIncomingRequest, String> {
    let mut request_line = String::new();
    let n = reader
        .read_line(&mut request_line)
        .await
        .map_err(|e| format!("read request line failed: {e}"))?;
    if n == 0 {
        return Err("connection closed".to_string());
    }
    let parts: Vec<&str> = request_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        return Err(format!("malformed HTTP request line: `{}`", request_line.trim()));
    }
    let method = parts[0].to_ascii_uppercase();
    let target = parts[1].to_string();

    let mut headers = Vec::new();
    let mut total_hdr_bytes = n;
    let mut content_length: usize = 0;
    loop {
        let mut line = String::new();
        let read = reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("read header failed: {e}"))?;
        if read == 0 {
            break;
        }
        total_hdr_bytes += read;
        if total_hdr_bytes > MAX_HTTP_HEADER_BYTES {
            return Err("HTTP headers exceeded safety limit".to_string());
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_string();
            let val = v.trim().to_string();
            if key.eq_ignore_ascii_case("content-length") {
                content_length = val.parse::<usize>().unwrap_or(0);
            }
            headers.push((key, val));
        }
    }
    if content_length > MAX_HTTP_BODY_BYTES {
        return Err("request body exceeded safety limit".to_string());
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader
            .read_exact(&mut body)
            .await
            .map_err(|e| format!("read body failed: {e}"))?;
    }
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
) {
    let payload = serde_json::json!({
        "error": {
            "code": deny_code,
            "message": message,
        }
    })
    .to_string();
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nX-OpenMA-Egress-Denied: {deny_code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let _ = writer.write_all(resp.as_bytes()).await;
    let _ = writer.flush().await;
}

struct EgressForwardPort<'a> {
    rt: &'a ProxyRuntime,
    host: String,
    port: u16,
    url: Option<String>,
    method: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    vault_rule: Option<VaultForwardRule>,
    resolved_addrs: Mutex<Vec<SocketAddr>>,
    injected_headers: Mutex<BTreeMap<String, String>>,
    upstream_response: Mutex<Option<(u16, Vec<(String, String)>, Vec<u8>)>>,
    deny_reason: Mutex<Option<(&'static str, String)>>,
}

impl<'a> egr_tokio::SandboxEgressGatewayAsyncPort for EgressForwardPort<'a> {
    fn execute<'b>(
        &'b self,
        effect: egr::Effect,
        _state: &'b egr::SandboxEgressGateway,
    ) -> impl core::future::Future<Output = egr::EffectOutcome> + Send + 'b {
        async move {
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
                    let (Some(rule), Some(vault)) = (&self.vault_rule, &self.rt.config.vault)
                    else {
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
                    let Some(ref target_url) = self.url else {
                        // CONNECT tunnel handled directly after ILVM approval
                        return egr::EffectOutcome::ForwardUpstreamRequestOk(true);
                    };
                    let Ok(req_method) = reqwest::Method::from_bytes(self.method.as_bytes()) else {
                        *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(("invalid_method", format!("invalid HTTP method {}", self.method)));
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
                                | "x-openma-egress-token"
                                | "x-openma-target-url"
                        ) || injected_lower.iter().any(|ik| ik == &lower)
                        {
                            continue;
                        }
                        req_builder = req_builder.header(k.as_str(), v.as_str());
                    }
                    for (k, v) in injected {
                        req_builder = req_builder.header(k, v);
                    }
                    if !self.body.is_empty() {
                        req_builder = req_builder.body(self.body.clone());
                    }

                    match req_builder.send().await {
                        Ok(resp) => {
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
                                    resp_headers.push((name.to_string(), val.to_string()));
                                }
                            }
                            match resp.bytes().await {
                                Ok(bytes) => {
                                    *self
                                        .upstream_response
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner()) =
                                        Some((status, resp_headers, bytes.to_vec()));
                                    egr::EffectOutcome::ForwardUpstreamRequestOk(true)
                                }
                                Err(e) => {
                                    *self.deny_reason.lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some(("upstream_read_ambiguous", e.to_string()));
                                    egr::EffectOutcome::Ambiguous
                                }
                            }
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
}

fn parse_host_and_port(target: &str, default_port: u16) -> Result<(String, u16), String> {
    let without_scheme = if let Some(pos) = target.find("://") {
        &target[pos + 3..]
    } else {
        target
    };
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    if let Some(rest) = host_port.strip_prefix('[') {
        let end = rest
            .find(']')
            .ok_or_else(|| "invalid IPv6 authority".to_string())?;
        let host = normalize_egress_host(&rest[..end])?;
        let port = rest[end + 1..]
            .strip_prefix(':')
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(default_port);
        return Ok((host, port));
    }
    if let Some((h, p)) = host_port.rsplit_once(':')
        && let Ok(port) = p.parse::<u16>()
    {
        return Ok((normalize_egress_host(h)?, port));
    }
    Ok((normalize_egress_host(host_port)?, default_port))
}

async fn handle_connection(mut stream: TcpStream, rt: Arc<ProxyRuntime>) -> Result<(), String> {
    let (read_half, mut write_half) = stream.split();
    let mut reader = BufReader::new(read_half);
    let req = read_incoming_http_request(&mut reader).await?;

    // Determine target URL/host:
    // 1. `CONNECT host:port` (HTTPS proxy tunnel)
    // 2. `/_openma_egress/forward` with `X-OpenMA-Egress-Token` & `X-OpenMA-Target-URL` (zero-MITM Vault forwarding)
    // 3. Standard HTTP proxy request (`GET http://host/path`)
    let is_connect = req.method == "CONNECT";
    let (target_url_opt, host, port) = if is_connect {
        let (h, p) = match parse_host_and_port(&req.target, 443) {
            Ok(v) => v,
            Err(msg) => {
                rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
                write_error_response(&mut write_half, 400, "Bad Request", "invalid_egress_host", &msg)
                    .await;
                return Ok(());
            }
        };
        (None, h, p)
    } else if req.target.starts_with("/_openma_egress/forward") {
        let supplied_tok = req
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("x-openma-egress-token"))
            .map(|(_, v)| v.as_str())
            .unwrap_or("");
        if supplied_tok != rt.config.proxy_token {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            write_error_response(
                &mut write_half,
                401,
                "Unauthorized",
                "invalid_egress_token",
                "missing or invalid X-OpenMA-Egress-Token",
            )
            .await;
            return Ok(());
        }
        let Some(target_url) = req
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
            )
            .await;
            return Ok(());
        };
        let default_port = if target_url.starts_with("https://") {
            443
        } else {
            80
        };
        let (h, p) = match parse_host_and_port(&target_url, default_port) {
            Ok(v) => v,
            Err(msg) => {
                rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
                write_error_response(&mut write_half, 400, "Bad Request", "invalid_egress_host", &msg)
                    .await;
                return Ok(());
            }
        };
        (Some(target_url), h, p)
    } else if req.target.starts_with("http://") || req.target.starts_with("https://") {
        let default_port = if req.target.starts_with("https://") {
            443
        } else {
            80
        };
        let (h, p) = match parse_host_and_port(&req.target, default_port) {
            Ok(v) => v,
            Err(msg) => {
                rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
                write_error_response(&mut write_half, 400, "Bad Request", "invalid_egress_host", &msg)
                    .await;
                return Ok(());
            }
        };
        (Some(req.target.clone()), h, p)
    } else {
        rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
        write_error_response(
            &mut write_half,
            400,
            "Bad Request",
            "unsupported_proxy_request",
            "expected absolute proxy URL, CONNECT authority, or /_openma_egress/forward",
        )
        .await;
        return Ok(());
    };

    // Pure Ring 1 policy + SSRF + Vault-binding evaluation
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
            write_error_response(&mut write_half, 403, "Forbidden", &code, &reason).await;
            return Ok(());
        }
    };

    // CONNECT tunnels do not terminate TLS so Vault header injection applies to HTTP / Gateway forwards
    let effective_rule = if is_connect { None } else { matched_rule };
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
        url: target_url_opt,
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
        write_error_response(&mut write_half, 403, "Forbidden", code, &msg).await;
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
            write_error_response(&mut write_half, 403, "Forbidden", code, &msg).await;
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
            write_error_response(&mut write_half, 504, "Gateway Timeout", code, &msg).await;
        } else {
            rt.metrics.denied_requests.fetch_add(1, Ordering::Relaxed);
            let (code, msg) = port_impl
                .deny_reason
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .unwrap_or(("upstream_error", "upstream request rejected".to_string()));
            write_error_response(&mut write_half, 502, "Bad Gateway", code, &msg).await;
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
                    last_err = Some((502u16, "Bad Gateway", "connect_failed", format!("upstream connect failed: {e}")));
                }
                Err(_) => {
                    last_err = Some((504u16, "Gateway Timeout", "connect_timeout", "upstream connect timed out".to_string()));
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
            write_error_response(&mut write_half, status, reason, code, &msg).await;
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
        head.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", body.len()));
        let _ = write_half.write_all(head.as_bytes()).await;
        let _ = write_half.write_all(&body).await;
        let _ = write_half.flush().await;
    }
    Ok(())
}
