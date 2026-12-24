//! Real Outbound MCP Transports (`Streamable HTTP` / `Legacy SSE` / Local `stdio`) +
//! `CompositeMcpTransport` router + built-in `DemoMcpTransport`.
//!
//! Protocol compliance:
//! - JSON-RPC 2.0 `initialize` -> `notifications/initialized` -> paginated `tools/list` (`nextCursor`)
//!   -> single-shot non-replayed `tools/call`.
//! - Parses standard MCP `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
//!   `openWorldHint`) so Ring 1 `ScoreboardDag` and `McpBondWorker` unlock safe concurrency.
//! - Enforces SSRF + DNS-pinning (`validate_and_pin_mcp_url`), per-call credential resolution,
//!   401/403 fast-fail (`AuthFailed`), and strict `Ambiguous` on `tools/call` timeouts/network drops.

use std::collections::{BTreeMap, BTreeSet};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::StreamExt;
use openma_core::pomdp::ToolHintProfile;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::contract::McpToolDefinition;
use crate::security::{
    EnvAndConfigCredentialProvider, McpCredentialProvider, McpTransportPolicy,
    validate_and_pin_mcp_url,
};

const MCP_PROTOCOL_VERSION: &str = "2025-03-26";

#[derive(Debug, Clone)]
pub enum McpListOutcome {
    Ok(Vec<McpToolDefinition>),
    AuthFailed { code: String, message: String },
    TransientError { code: String, message: String },
}

#[derive(Debug, Clone)]
pub enum McpCallOutcome {
    Ok { output: serde_json::Value },
    AuthFailed { code: String, message: String },
    Rejected { code: String, message: String },
    /// Network drop or timeout after outbound transmission — strictly NEVER retried!
    Ambiguous { reason: String },
}

#[async_trait]
pub trait McpTransport: Send + Sync {
    async fn list_tools(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
    ) -> McpListOutcome;

    async fn call_tool(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) -> McpCallOutcome;
}

/// Real MCP Client speaking Streamable HTTP (`2025-03-26`, both `application/json` and
/// `text/event-stream` responses) AND Legacy SSE (`GET` endpoint discovery + `POST` RPC).
pub struct HttpMcpTransport {
    policy: McpTransportPolicy,
    credentials: Arc<dyn McpCredentialProvider>,
}

impl Default for HttpMcpTransport {
    fn default() -> Self {
        Self::new(
            McpTransportPolicy::default(),
            Arc::new(EnvAndConfigCredentialProvider::new()),
        )
    }
}

impl HttpMcpTransport {
    pub fn new(policy: McpTransportPolicy, credentials: Arc<dyn McpCredentialProvider>) -> Self {
        Self {
            policy,
            credentials,
        }
    }

    fn effective_timeout(&self, cfg: &serde_json::Value, default_ms: u64) -> Duration {
        let ms = cfg
            .get("timeout_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(default_ms)
            .clamp(50, 120_000);
        Duration::from_millis(ms)
    }

    async fn build_pinned_client(
        &self,
        raw_url: &str,
        timeout: Duration,
    ) -> Result<(reqwest::Client, crate::security::ParsedMcpUrl), String> {
        let (parsed, addrs) = validate_and_pin_mcp_url(raw_url, &self.policy).await?;
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout);
        if parsed.host.parse::<std::net::IpAddr>().is_err() {
            builder = builder.resolve_to_addrs(&parsed.host, &addrs);
        }
        let client = builder
            .build()
            .map_err(|e| format!("failed to build pinned MCP HTTP client: {e}"))?;
        Ok((client, parsed))
    }

    fn apply_headers(
        mut req: reqwest::RequestBuilder,
        headers: &BTreeMap<String, String>,
        session_id: Option<&str>,
    ) -> reqwest::RequestBuilder {
        req = req
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", MCP_PROTOCOL_VERSION);
        if let Some(sid) = session_id {
            req = req.header("Mcp-Session-Id", sid);
        }
        for (k, v) in headers {
            req = req.header(k.as_str(), v.as_str());
        }
        req
    }

    async fn post_jsonrpc_streamable(
        &self,
        client: &reqwest::Client,
        url: &str,
        headers: &BTreeMap<String, String>,
        session_id: Option<&str>,
        payload: &serde_json::Value,
        expected_id: Option<u64>,
    ) -> Result<(Option<String>, serde_json::Value), HttpRpcError> {
        let resp = Self::apply_headers(client.post(url), headers, session_id)
            .json(payload)
            .send()
            .await
            .map_err(|e| HttpRpcError::Transport(e.to_string()))?;

        let status = resp.status();
        let next_session_id = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        if status.as_u16() == 401 || status.as_u16() == 403 {
            let body = read_bounded_text(resp, 4096).await.unwrap_or_default();
            return Err(HttpRpcError::Auth {
                code: status.as_u16().to_string(),
                message: if body.is_empty() {
                    format!("HTTP {status}")
                } else {
                    body
                },
            });
        }
        if status.as_u16() == 202 || expected_id.is_none() {
            if status.is_success() {
                return Ok((next_session_id, serde_json::Value::Null));
            }
            let body = read_bounded_text(resp, 4096).await.unwrap_or_default();
            return Err(HttpRpcError::Http {
                status: status.as_u16(),
                message: body,
            });
        }
        if !status.is_success() {
            let body = read_bounded_text(resp, 4096).await.unwrap_or_default();
            return Err(HttpRpcError::Http {
                status: status.as_u16(),
                message: if body.is_empty() {
                    format!("HTTP {status}")
                } else {
                    body
                },
            });
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        let body_text = read_bounded_text(resp, self.policy.max_response_bytes)
            .await
            .map_err(HttpRpcError::Transport)?;

        let json_val = if content_type.contains("text/event-stream") {
            extract_jsonrpc_from_sse(&body_text, expected_id)
                .ok_or_else(|| HttpRpcError::Protocol("SSE stream contained no matching JSON-RPC response".into()))?
        } else {
            serde_json::from_str::<serde_json::Value>(&body_text)
                .map_err(|e| HttpRpcError::Protocol(format!("invalid MCP JSON response: {e}")))?
        };

        Ok((next_session_id, json_val))
    }

    async fn run_legacy_sse_rpc(
        &self,
        url: &str,
        headers: &BTreeMap<String, String>,
        timeout: Duration,
        is_list: bool,
        tool_name: Option<&str>,
        arguments: Option<&serde_json::Value>,
    ) -> Result<serde_json::Value, HttpRpcError> {
        let (sse_client, parsed_base) = self
            .build_pinned_client(url, timeout)
            .await
            .map_err(HttpRpcError::Policy)?;

        let mut get_req = sse_client
            .get(url)
            .header("Accept", "text/event-stream");
        for (k, v) in headers {
            get_req = get_req.header(k.as_str(), v.as_str());
        }
        let resp = get_req
            .send()
            .await
            .map_err(|e| HttpRpcError::Transport(e.to_string()))?;
        let status = resp.status();
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(HttpRpcError::Auth {
                code: status.as_u16().to_string(),
                message: format!("SSE endpoint rejected auth (HTTP {status})"),
            });
        }
        if !status.is_success() {
            return Err(HttpRpcError::Http {
                status: status.as_u16(),
                message: format!("SSE connect failed with HTTP {status}"),
            });
        }

        let mut stream = resp.bytes_stream();
        let mut buf = String::new();
        let mut post_endpoint: Option<String> = None;

        let deadline = tokio::time::Instant::now() + timeout;
        // 1. Read `event: endpoint` from Legacy SSE stream
        while post_endpoint.is_none() {
            let rem = deadline
                .checked_duration_since(tokio::time::Instant::now())
                .ok_or_else(|| HttpRpcError::Transport("timed out waiting for SSE endpoint event".into()))?;
            let next = tokio::time::timeout(rem, stream.next())
                .await
                .map_err(|_| HttpRpcError::Transport("timed out waiting for SSE endpoint event".into()))?;
            let Some(chunk_res) = next else {
                return Err(HttpRpcError::Transport("SSE stream closed before endpoint event".into()));
            };
            let chunk = chunk_res.map_err(|e| HttpRpcError::Transport(e.to_string()))?;
            buf.push_str(&String::from_utf8_lossy(&chunk));
            if buf.len() > self.policy.max_response_bytes {
                return Err(HttpRpcError::Protocol("SSE buffer exceeded max_response_bytes".into()));
            }
            while let Some(ev) = pop_sse_event(&mut buf) {
                if ev.event.as_deref() == Some("endpoint") && !ev.data.trim().is_empty() {
                    let resolved = parsed_base
                        .resolve_relative(ev.data.trim())
                        .map_err(HttpRpcError::Policy)?;
                    post_endpoint = Some(resolved);
                    break;
                }
            }
        }
        let post_url = post_endpoint.unwrap();
        // Re-validate & pin the server-advertised POST endpoint against SSRF!
        let (post_client, _) = self
            .build_pinned_client(&post_url, timeout)
            .await
            .map_err(HttpRpcError::Policy)?;

        // 2. initialize (id = 1)
        let init_req = jsonrpc_initialize_req(1);
        Self::apply_headers(post_client.post(&post_url), headers, None)
            .json(&init_req)
            .send()
            .await
            .map_err(|e| HttpRpcError::Transport(e.to_string()))?;
        let init_resp = read_sse_jsonrpc_id(
            &mut stream,
            &mut buf,
            1,
            deadline,
            self.policy.max_response_bytes,
        )
        .await?;
        check_jsonrpc_error(&init_resp)?;

        // 3. notifications/initialized
        let notif = jsonrpc_initialized_notification();
        let _ = Self::apply_headers(post_client.post(&post_url), headers, None)
            .json(&notif)
            .send()
            .await;

        if is_list {
            let mut all_tools = Vec::new();
            let mut seen_names = BTreeSet::new();
            let mut seen_cursors = BTreeSet::new();
            let mut cursor: Option<String> = None;
            for page in 0..self.policy.max_list_pages {
                let req_id = 2 + page as u64;
                let list_req = jsonrpc_tools_list_req(req_id, cursor.as_deref());
                let post_resp = Self::apply_headers(post_client.post(&post_url), headers, None)
                    .json(&list_req)
                    .send()
                    .await
                    .map_err(|e| HttpRpcError::Transport(e.to_string()))?;
                if !post_resp.status().is_success() {
                    return Err(HttpRpcError::Http {
                        status: post_resp.status().as_u16(),
                        message: "SSE POST tools/list failed".into(),
                    });
                }
                let resp_msg = read_sse_jsonrpc_id(
                    &mut stream,
                    &mut buf,
                    req_id,
                    deadline,
                    self.policy.max_response_bytes,
                )
                .await?;
                let result = check_jsonrpc_error(&resp_msg)?;
                let (page_tools, next_cursor) = parse_tools_list_result(result);
                for t in page_tools {
                    if seen_names.insert(t.name.clone()) {
                        all_tools.push(t);
                    }
                }
                match next_cursor {
                    Some(c) if seen_cursors.insert(c.clone()) => cursor = Some(c),
                    _ => break,
                }
            }
            Ok(serde_json::to_value(&all_tools).unwrap_or(serde_json::json!([])))
        } else {
            let req_id = 2u64;
            let call_req = jsonrpc_tools_call_req(
                req_id,
                tool_name.unwrap_or(""),
                arguments.unwrap_or(&serde_json::Value::Null),
            );
            let post_resp = Self::apply_headers(post_client.post(&post_url), headers, None)
                .json(&call_req)
                .send()
                .await
                .map_err(|e| HttpRpcError::Transport(e.to_string()))?;
            if post_resp.status().as_u16() == 401 || post_resp.status().as_u16() == 403 {
                return Err(HttpRpcError::Auth {
                    code: post_resp.status().as_u16().to_string(),
                    message: "SSE tools/call auth rejected".into(),
                });
            }
            if !post_resp.status().is_success() {
                return Err(HttpRpcError::Http {
                    status: post_resp.status().as_u16(),
                    message: "SSE POST tools/call failed".into(),
                });
            }
            let resp_msg = read_sse_jsonrpc_id(
                &mut stream,
                &mut buf,
                req_id,
                deadline,
                self.policy.max_response_bytes,
            )
            .await?;
            let result = check_jsonrpc_error(&resp_msg)?;
            Ok(result.clone())
        }
    }
}

enum HttpRpcError {
    Policy(String),
    Auth { code: String, message: String },
    Http { status: u16, message: String },
    RpcError { code: i64, message: String },
    Protocol(String),
    Transport(String),
}

#[async_trait]
impl McpTransport for HttpMcpTransport {
    async fn list_tools(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
    ) -> McpListOutcome {
        let Some(url) = transport_config.get("url").and_then(|v| v.as_str()) else {
            return McpListOutcome::TransientError {
                code: "missing_url".to_string(),
                message: format!("HTTP MCP server `{server_name}` missing transport_config.url"),
            };
        };
        let headers = match self
            .credentials
            .resolve_headers(server_name, transport_config)
            .await
        {
            Ok(h) => h,
            Err(msg) => {
                return McpListOutcome::AuthFailed {
                    code: "missing_credentials".to_string(),
                    message: msg,
                };
            }
        };
        let timeout = self.effective_timeout(transport_config, self.policy.default_list_timeout_ms);
        let kind = transport_config
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("streamable_http");

        if kind == "sse" {
            return match self
                .run_legacy_sse_rpc(url, &headers, timeout, true, None, None)
                .await
            {
                Ok(v) => {
                    let defs: Vec<McpToolDefinition> =
                        serde_json::from_value(v).unwrap_or_default();
                    McpListOutcome::Ok(defs)
                }
                Err(HttpRpcError::Auth { code, message }) => {
                    McpListOutcome::AuthFailed { code, message }
                }
                Err(HttpRpcError::Policy(msg)) => McpListOutcome::AuthFailed {
                    code: "ssrf_blocked".to_string(),
                    message: msg,
                },
                Err(other) => McpListOutcome::TransientError {
                    code: "sse_list_error".to_string(),
                    message: format_rpc_err(other),
                },
            };
        }

        let (client, _parsed) = match self.build_pinned_client(url, timeout).await {
            Ok(ok) => ok,
            Err(msg) => {
                return McpListOutcome::AuthFailed {
                    code: "ssrf_blocked".to_string(),
                    message: msg,
                };
            }
        };

        // 1. initialize
        let init_payload = jsonrpc_initialize_req(1);
        let session_id = match self
            .post_jsonrpc_streamable(&client, url, &headers, None, &init_payload, Some(1))
            .await
        {
            Ok((sid, resp)) => match check_jsonrpc_error(&resp) {
                Ok(_) => sid,
                Err(e) => {
                    return McpListOutcome::TransientError {
                        code: "init_rpc_error".to_string(),
                        message: format_rpc_err(e),
                    };
                }
            },
            Err(HttpRpcError::Auth { code, message }) => {
                return McpListOutcome::AuthFailed { code, message };
            }
            Err(e) => {
                return McpListOutcome::TransientError {
                    code: "init_failed".to_string(),
                    message: format_rpc_err(e),
                };
            }
        };

        // 2. notifications/initialized (best-effort)
        let _ = self
            .post_jsonrpc_streamable(
                &client,
                url,
                &headers,
                session_id.as_deref(),
                &jsonrpc_initialized_notification(),
                None,
            )
            .await;

        // 3. Paginated tools/list (deduplicated & protected against repeating cursor loops)
        let mut all_tools = Vec::new();
        let mut seen_names = BTreeSet::new();
        let mut seen_cursors = BTreeSet::new();
        let mut cursor: Option<String> = None;
        for page in 0..self.policy.max_list_pages {
            let req_id = 2 + page as u64;
            let list_payload = jsonrpc_tools_list_req(req_id, cursor.as_deref());
            match self
                .post_jsonrpc_streamable(
                    &client,
                    url,
                    &headers,
                    session_id.as_deref(),
                    &list_payload,
                    Some(req_id),
                )
                .await
            {
                Ok((_sid, resp)) => match check_jsonrpc_error(&resp) {
                    Ok(result) => {
                        let (page_tools, next_cursor) = parse_tools_list_result(result);
                        for t in page_tools {
                            if seen_names.insert(t.name.clone()) {
                                all_tools.push(t);
                            }
                        }
                        match next_cursor {
                            Some(c) if seen_cursors.insert(c.clone()) => cursor = Some(c),
                            _ => break,
                        }
                    }
                    Err(e) => {
                        return McpListOutcome::TransientError {
                            code: "tools_list_rpc_error".to_string(),
                            message: format_rpc_err(e),
                        };
                    }
                },
                Err(HttpRpcError::Auth { code, message }) => {
                    return McpListOutcome::AuthFailed { code, message };
                }
                Err(e) => {
                    return McpListOutcome::TransientError {
                        code: "tools_list_failed".to_string(),
                        message: format_rpc_err(e),
                    };
                }
            }
        }

        McpListOutcome::Ok(all_tools)
    }

    async fn call_tool(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) -> McpCallOutcome {
        let Some(url) = transport_config.get("url").and_then(|v| v.as_str()) else {
            return McpCallOutcome::Rejected {
                code: "missing_url".to_string(),
                message: format!("HTTP MCP server `{server_name}` missing transport_config.url"),
            };
        };
        let headers = match self
            .credentials
            .resolve_headers(server_name, transport_config)
            .await
        {
            Ok(h) => h,
            Err(msg) => {
                return McpCallOutcome::AuthFailed {
                    code: "missing_credentials".to_string(),
                    message: msg,
                };
            }
        };
        let timeout = self.effective_timeout(transport_config, self.policy.default_call_timeout_ms);
        let kind = transport_config
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("streamable_http");

        if kind == "sse" {
            return match self
                .run_legacy_sse_rpc(url, &headers, timeout, false, Some(tool_name), Some(arguments))
                .await
            {
                Ok(result) => map_tools_call_result(result),
                Err(HttpRpcError::Auth { code, message }) => {
                    McpCallOutcome::AuthFailed { code, message }
                }
                Err(HttpRpcError::Policy(msg)) => McpCallOutcome::Rejected {
                    code: "ssrf_blocked".to_string(),
                    message: msg,
                },
                Err(HttpRpcError::RpcError { code, message }) => McpCallOutcome::Rejected {
                    code: format!("rpc_{code}"),
                    message,
                },
                Err(HttpRpcError::Http { status, message }) if (400..500).contains(&status) => {
                    McpCallOutcome::Rejected {
                        code: format!("http_{status}"),
                        message,
                    }
                }
                Err(other) => McpCallOutcome::Ambiguous {
                    reason: format_rpc_err(other),
                },
            };
        }

        let (client, _parsed) = match self.build_pinned_client(url, timeout).await {
            Ok(ok) => ok,
            Err(msg) => {
                return McpCallOutcome::Rejected {
                    code: "ssrf_blocked".to_string(),
                    message: msg,
                };
            }
        };

        // 1. initialize
        let session_id = match self
            .post_jsonrpc_streamable(
                &client,
                url,
                &headers,
                None,
                &jsonrpc_initialize_req(1),
                Some(1),
            )
            .await
        {
            Ok((sid, resp)) => match check_jsonrpc_error(&resp) {
                Ok(_) => sid,
                Err(HttpRpcError::RpcError { code, message }) => {
                    return McpCallOutcome::Rejected {
                        code: format!("init_rpc_{code}"),
                        message,
                    };
                }
                Err(e) => {
                    return McpCallOutcome::Rejected {
                        code: "init_failed".to_string(),
                        message: format_rpc_err(e),
                    };
                }
            },
            Err(HttpRpcError::Auth { code, message }) => {
                return McpCallOutcome::AuthFailed { code, message };
            }
            Err(e) => {
                return McpCallOutcome::Rejected {
                    code: "init_unreachable".to_string(),
                    message: format_rpc_err(e),
                };
            }
        };

        // 2. notifications/initialized
        let _ = self
            .post_jsonrpc_streamable(
                &client,
                url,
                &headers,
                session_id.as_deref(),
                &jsonrpc_initialized_notification(),
                None,
            )
            .await;

        // 3. Single-shot tools/call (NEVER retried on network drop or timeout -> Ambiguous!)
        let call_payload = jsonrpc_tools_call_req(2, tool_name, arguments);
        match self
            .post_jsonrpc_streamable(
                &client,
                url,
                &headers,
                session_id.as_deref(),
                &call_payload,
                Some(2),
            )
            .await
        {
            Ok((_sid, resp)) => match check_jsonrpc_error(&resp) {
                Ok(result) => map_tools_call_result(result.clone()),
                Err(HttpRpcError::RpcError { code, message }) => McpCallOutcome::Rejected {
                    code: format!("rpc_{code}"),
                    message,
                },
                Err(e) => McpCallOutcome::Ambiguous {
                    reason: format_rpc_err(e),
                },
            },
            Err(HttpRpcError::Auth { code, message }) => {
                McpCallOutcome::AuthFailed { code, message }
            }
            Err(HttpRpcError::Http { status, message }) if (400..500).contains(&status) => {
                McpCallOutcome::Rejected {
                    code: format!("http_{status}"),
                    message,
                }
            }
            Err(other) => McpCallOutcome::Ambiguous {
                reason: format_rpc_err(other),
            },
        }
    }
}

/// Real Local `stdio` Child-Process MCP Client (speaks line-delimited JSON-RPC 2.0 over stdin/stdout).
pub struct StdioMcpTransport {
    policy: McpTransportPolicy,
}

impl Default for StdioMcpTransport {
    fn default() -> Self {
        Self::new(McpTransportPolicy::default())
    }
}

impl StdioMcpTransport {
    pub fn new(policy: McpTransportPolicy) -> Self {
        Self { policy }
    }

    async fn run_stdio_session(
        &self,
        transport_config: &serde_json::Value,
        timeout: Duration,
        is_list: bool,
        tool_name: Option<&str>,
        arguments: Option<&serde_json::Value>,
    ) -> Result<serde_json::Value, HttpRpcError> {
        if !self.policy.allow_stdio {
            return Err(HttpRpcError::Policy(
                "local stdio MCP servers are disabled by McpTransportPolicy.allow_stdio=false"
                    .to_string(),
            ));
        }
        let Some(program) = transport_config.get("command").and_then(|v| v.as_str()) else {
            return Err(HttpRpcError::Policy(
                "stdio MCP server missing transport_config.command".to_string(),
            ));
        };
        let args: Vec<String> = transport_config
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();

        let mut cmd = Command::new(program);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(cwd) = transport_config.get("cwd").and_then(|v| v.as_str()) {
            cmd.current_dir(cwd);
        }
        if let Some(env_obj) = transport_config.get("env").and_then(|v| v.as_object()) {
            for (k, v) in env_obj {
                if let Some(val) = v.as_str() {
                    cmd.env(k, val);
                }
            }
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| HttpRpcError::Transport(format!("failed to spawn stdio MCP `{program}`: {e}")))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| HttpRpcError::Transport("stdio MCP missing stdin pipe".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| HttpRpcError::Transport("stdio MCP missing stdout pipe".into()))?;
        let mut reader = BufReader::new(stdout);
        let deadline = tokio::time::Instant::now() + timeout;

        // 1. initialize
        write_jsonrpc_line(&mut stdin, &jsonrpc_initialize_req(1)).await?;
        let init_resp = read_stdio_jsonrpc_id(&mut reader, 1, deadline, self.policy.max_response_bytes).await?;
        check_jsonrpc_error(&init_resp)?;

        // 2. notifications/initialized
        write_jsonrpc_line(&mut stdin, &jsonrpc_initialized_notification()).await?;

        let result = if is_list {
            let mut all_tools = Vec::new();
            let mut seen_names = BTreeSet::new();
            let mut seen_cursors = BTreeSet::new();
            let mut cursor: Option<String> = None;
            for page in 0..self.policy.max_list_pages {
                let req_id = 2 + page as u64;
                write_jsonrpc_line(&mut stdin, &jsonrpc_tools_list_req(req_id, cursor.as_deref())).await?;
                let resp = read_stdio_jsonrpc_id(
                    &mut reader,
                    req_id,
                    deadline,
                    self.policy.max_response_bytes,
                )
                .await?;
                let res_obj = check_jsonrpc_error(&resp)?;
                let (page_tools, next_cursor) = parse_tools_list_result(res_obj);
                for t in page_tools {
                    if seen_names.insert(t.name.clone()) {
                        all_tools.push(t);
                    }
                }
                match next_cursor {
                    Some(c) if seen_cursors.insert(c.clone()) => cursor = Some(c),
                    _ => break,
                }
            }
            serde_json::to_value(&all_tools).unwrap_or(serde_json::json!([]))
        } else {
            write_jsonrpc_line(
                &mut stdin,
                &jsonrpc_tools_call_req(
                    2,
                    tool_name.unwrap_or(""),
                    arguments.unwrap_or(&serde_json::Value::Null),
                ),
            )
            .await?;
            let resp = read_stdio_jsonrpc_id(
                &mut reader,
                2,
                deadline,
                self.policy.max_response_bytes,
            )
            .await?;
            check_jsonrpc_error(&resp)?.clone()
        };

        drop(stdin);
        let _ = child.kill().await;
        Ok(result)
    }
}

#[async_trait]
impl McpTransport for StdioMcpTransport {
    async fn list_tools(
        &self,
        _server_name: &str,
        transport_config: &serde_json::Value,
    ) -> McpListOutcome {
        let timeout_ms = transport_config
            .get("timeout_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(self.policy.default_list_timeout_ms)
            .clamp(50, 120_000);
        match self
            .run_stdio_session(
                transport_config,
                Duration::from_millis(timeout_ms),
                true,
                None,
                None,
            )
            .await
        {
            Ok(v) => McpListOutcome::Ok(serde_json::from_value(v).unwrap_or_default()),
            Err(HttpRpcError::Policy(msg)) => McpListOutcome::AuthFailed {
                code: "stdio_policy_denied".to_string(),
                message: msg,
            },
            Err(other) => McpListOutcome::TransientError {
                code: "stdio_list_failed".to_string(),
                message: format_rpc_err(other),
            },
        }
    }

    async fn call_tool(
        &self,
        _server_name: &str,
        transport_config: &serde_json::Value,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) -> McpCallOutcome {
        let timeout_ms = transport_config
            .get("timeout_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(self.policy.default_call_timeout_ms)
            .clamp(50, 120_000);
        match self
            .run_stdio_session(
                transport_config,
                Duration::from_millis(timeout_ms),
                false,
                Some(tool_name),
                Some(arguments),
            )
            .await
        {
            Ok(result) => map_tools_call_result(result),
            Err(HttpRpcError::Policy(msg)) => McpCallOutcome::Rejected {
                code: "stdio_policy_denied".to_string(),
                message: msg,
            },
            Err(HttpRpcError::RpcError { code, message }) => McpCallOutcome::Rejected {
                code: format!("rpc_{code}"),
                message,
            },
            Err(other) => McpCallOutcome::Ambiguous {
                reason: format_rpc_err(other),
            },
        }
    }
}

/// Production router multiplexing Streamable HTTP, Legacy SSE, Local `stdio`, and built-in Demo.
pub struct CompositeMcpTransport {
    http: HttpMcpTransport,
    stdio: StdioMcpTransport,
    demo: DemoMcpTransport,
}

impl Default for CompositeMcpTransport {
    fn default() -> Self {
        Self::new(
            McpTransportPolicy::default(),
            Arc::new(EnvAndConfigCredentialProvider::new()),
        )
    }
}

impl CompositeMcpTransport {
    pub fn new(policy: McpTransportPolicy, credentials: Arc<dyn McpCredentialProvider>) -> Self {
        Self {
            http: HttpMcpTransport::new(policy.clone(), credentials),
            stdio: StdioMcpTransport::new(policy),
            demo: DemoMcpTransport::new(),
        }
    }

    pub fn from_env() -> Self {
        Self::new(
            McpTransportPolicy::from_env(),
            Arc::new(EnvAndConfigCredentialProvider::new()),
        )
    }

    fn route_kind<'a>(&self, transport_config: &'a serde_json::Value) -> &'a str {
        if let Some(t) = transport_config.get("type").and_then(|v| v.as_str()) {
            return t;
        }
        if transport_config.get("url").and_then(|v| v.as_str()).is_some() {
            return "streamable_http";
        }
        if transport_config
            .get("command")
            .and_then(|v| v.as_str())
            .is_some()
        {
            return "stdio";
        }
        "demo"
    }
}

#[async_trait]
impl McpTransport for CompositeMcpTransport {
    async fn list_tools(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
    ) -> McpListOutcome {
        match self.route_kind(transport_config) {
            "http" | "streamable_http" | "sse" => {
                self.http.list_tools(server_name, transport_config).await
            }
            "stdio" => self.stdio.list_tools(server_name, transport_config).await,
            _ => self.demo.list_tools(server_name, transport_config).await,
        }
    }

    async fn call_tool(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) -> McpCallOutcome {
        match self.route_kind(transport_config) {
            "http" | "streamable_http" | "sse" => {
                self.http
                    .call_tool(server_name, transport_config, tool_name, arguments)
                    .await
            }
            "stdio" => {
                self.stdio
                    .call_tool(server_name, transport_config, tool_name, arguments)
                    .await
            }
            _ => {
                self.demo
                    .call_tool(server_name, transport_config, tool_name, arguments)
                    .await
            }
        }
    }
}

/// Zero-network built-in MCP server registry for local trial and integration testing.
#[derive(Debug, Default)]
pub struct DemoMcpTransport;

impl DemoMcpTransport {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl McpTransport for DemoMcpTransport {
    async fn list_tools(
        &self,
        server_name: &str,
        _transport_config: &serde_json::Value,
    ) -> McpListOutcome {
        match server_name {
            "openma-docs" | "docs" => McpListOutcome::Ok(vec![
                McpToolDefinition {
                    name: "search_architecture_docs".to_string(),
                    description: "Search OpenMA v2 architecture ADRs and formal verification guides".to_string(),
                    input_schema: serde_json::json!({
                        "type": "object",
                        "properties": { "query": { "type": "string" } },
                        "required": ["query"]
                    }),
                    read_only: true,
                    annotations: Some(ToolHintProfile {
                        read_only_hint: Some(true),
                        destructive_hint: Some(false),
                        idempotent_hint: Some(true),
                        open_world_hint: Some(false),
                    }),
                },
                McpToolDefinition {
                    name: "get_adr_summary".to_string(),
                    description: "Retrieve concise summary for a specific ADR number".to_string(),
                    input_schema: serde_json::json!({
                        "type": "object",
                        "properties": { "adr": { "type": "string" } },
                        "required": ["adr"]
                    }),
                    read_only: true,
                    annotations: Some(ToolHintProfile {
                        read_only_hint: Some(true),
                        destructive_hint: Some(false),
                        idempotent_hint: Some(true),
                        open_world_hint: Some(false),
                    }),
                },
                McpToolDefinition {
                    name: "record_audit_note".to_string(),
                    description: "Append a structured audit note to the MCP docs ledger".to_string(),
                    input_schema: serde_json::json!({
                        "type": "object",
                        "properties": { "note": { "type": "string" } },
                        "required": ["note"]
                    }),
                    read_only: false,
                    annotations: Some(ToolHintProfile {
                        read_only_hint: Some(false),
                        destructive_hint: Some(false),
                        idempotent_hint: Some(false),
                        open_world_hint: Some(true),
                    }),
                },
            ]),
            other => McpListOutcome::TransientError {
                code: "unknown_demo_server".to_string(),
                message: format!("demo MCP server `{other}` not registered"),
            },
        }
    }

    async fn call_tool(
        &self,
        server_name: &str,
        _transport_config: &serde_json::Value,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) -> McpCallOutcome {
        match (server_name, tool_name) {
            ("openma-docs" | "docs", "search_architecture_docs") => {
                let q = arguments
                    .get("query")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                McpCallOutcome::Ok {
                    output: serde_json::json!({
                        "server": server_name,
                        "query": q,
                        "matches": [
                            { "adr": "0021", "title": "OpenMA v2 Five-Ring Onion & EventLog-Decoupled MCP Bond" },
                            { "adr": "0091", "title": "Thread MCP Discovery State & Compaction Prompt Cache Prefix Freeze" }
                        ]
                    }),
                }
            }
            ("openma-docs" | "docs", "get_adr_summary") => {
                let adr = arguments
                    .get("adr")
                    .and_then(|v| v.as_str())
                    .unwrap_or("0021");
                McpCallOutcome::Ok {
                    output: serde_json::json!({
                        "adr": adr,
                        "summary": "MCP Bond executes asynchronously via EventLog and 3 isolated private tables."
                    }),
                }
            }
            ("openma-docs" | "docs", "record_audit_note") => {
                let note = arguments
                    .get("note")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                McpCallOutcome::Ok {
                    output: serde_json::json!({ "recorded": true, "note": note }),
                }
            }
            _ => McpCallOutcome::Rejected {
                code: "tool_not_found".to_string(),
                message: format!("unknown tool `{tool_name}` on server `{server_name}`"),
            },
        }
    }
}

// ---------- JSON-RPC 2.0 & SSE Framing Helpers ----------

fn jsonrpc_initialize_req(id: u64) -> serde_json::Value {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "initialize",
        "params": {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {
                "name": "openma-mcp-bond",
                "version": "2.0.0-alpha.0"
            }
        }
    })
}

fn jsonrpc_initialized_notification() -> serde_json::Value {
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    })
}

fn jsonrpc_tools_list_req(id: u64, cursor: Option<&str>) -> serde_json::Value {
    let params = match cursor {
        Some(c) => serde_json::json!({ "cursor": c }),
        None => serde_json::json!({}),
    };
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/list",
        "params": params
    })
}

fn jsonrpc_tools_call_req(
    id: u64,
    tool_name: &str,
    arguments: &serde_json::Value,
) -> serde_json::Value {
    let args = if arguments.is_object() {
        arguments.clone()
    } else {
        serde_json::json!({})
    };
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": args
        }
    })
}

fn check_jsonrpc_error(msg: &serde_json::Value) -> Result<&serde_json::Value, HttpRpcError> {
    if let Some(err) = msg.get("error").filter(|e| !e.is_null()) {
        let code = err["code"].as_i64().unwrap_or(-32000);
        let message = err["message"]
            .as_str()
            .unwrap_or("MCP JSON-RPC error")
            .to_string();
        return Err(HttpRpcError::RpcError { code, message });
    }
    Ok(msg.get("result").unwrap_or(&serde_json::Value::Null))
}

fn parse_tools_list_result(result: &serde_json::Value) -> (Vec<McpToolDefinition>, Option<String>) {
    let next_cursor = result
        .get("nextCursor")
        .or_else(|| result.get("next_cursor"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut out = Vec::new();
    if let Some(arr) = result.get("tools").and_then(|v| v.as_array()) {
        for item in arr {
            let Some(name) = item.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            let description = item
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let input_schema = item
                .get("inputSchema")
                .or_else(|| item.get("input_schema"))
                .cloned()
                .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));
            let annotations = item
                .get("annotations")
                .and_then(|v| serde_json::from_value::<ToolHintProfile>(v.clone()).ok());
            let read_only = annotations
                .as_ref()
                .and_then(|a| a.read_only_hint)
                .unwrap_or_else(|| item.get("readOnly").and_then(|v| v.as_bool()).unwrap_or(false));
            out.push(McpToolDefinition {
                name: name.to_string(),
                description,
                input_schema,
                read_only,
                annotations,
            });
        }
    }
    (out, next_cursor)
}

fn map_tools_call_result(result: serde_json::Value) -> McpCallOutcome {
    let is_error = result
        .get("isError")
        .or_else(|| result.get("is_error"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if is_error {
        let message = result
            .get("content")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.iter().find_map(|c| c.get("text").and_then(|t| t.as_str())))
            .map(str::to_string)
            .unwrap_or_else(|| result.to_string());
        return McpCallOutcome::Rejected {
            code: "tool_is_error".to_string(),
            message,
        };
    }
    McpCallOutcome::Ok { output: result }
}

fn format_rpc_err(err: HttpRpcError) -> String {
    match err {
        HttpRpcError::Policy(m) => m,
        HttpRpcError::Auth { code, message } => format!("auth({code}): {message}"),
        HttpRpcError::Http { status, message } => format!("http({status}): {message}"),
        HttpRpcError::RpcError { code, message } => format!("jsonrpc({code}): {message}"),
        HttpRpcError::Protocol(m) => m,
        HttpRpcError::Transport(m) => m,
    }
}

async fn read_bounded_text(resp: reqwest::Response, max_bytes: usize) -> Result<String, String> {
    let mut stream = resp.bytes_stream();
    let mut out = Vec::new();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("response stream read error: {e}"))?;
        if out.len() + bytes.len() > max_bytes {
            let take = max_bytes.saturating_sub(out.len());
            out.extend_from_slice(&bytes[..take]);
            break;
        }
        out.extend_from_slice(&bytes);
    }
    Ok(String::from_utf8_lossy(&out).to_string())
}

struct SseEvent {
    event: Option<String>,
    data: String,
}

fn pop_sse_event(buf: &mut String) -> Option<SseEvent> {
    // Support both `\n\n` and `\r\n\r\n` delimiters.
    let (sep_pos, sep_len) = match (buf.find("\r\n\r\n"), buf.find("\n\n")) {
        (Some(a), Some(b)) if a < b => (a, 4),
        (Some(a), None) => (a, 4),
        (_, Some(b)) => (b, 2),
        (None, None) => return None,
    };
    let block = buf[..sep_pos].to_string();
    buf.drain(..sep_pos + sep_len);
    let mut event: Option<String> = None;
    let mut data_lines: Vec<String> = Vec::new();
    for line in block.lines() {
        let l = line.trim_end_matches('\r');
        if let Some(ev) = l.strip_prefix("event:") {
            event = Some(ev.trim().to_string());
        } else if let Some(d) = l.strip_prefix("data:") {
            data_lines.push(d.trim_start().to_string());
        }
    }
    Some(SseEvent {
        event,
        data: data_lines.join("\n"),
    })
}

fn extract_jsonrpc_from_sse(raw: &str, expected_id: Option<u64>) -> Option<serde_json::Value> {
    let mut buf = format!("{raw}\n\n");
    let mut last_json = None;
    while let Some(ev) = pop_sse_event(&mut buf) {
        let d = ev.data.trim();
        if d.is_empty() || d == "[DONE]" {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(d) {
            if let Some(id) = expected_id {
                if v.get("id").and_then(|x| x.as_u64()) == Some(id) {
                    return Some(v);
                }
            }
            last_json = Some(v);
        }
    }
    last_json
}

async fn read_sse_jsonrpc_id<S, B, E>(
    stream: &mut S,
    buf: &mut String,
    expected_id: u64,
    deadline: tokio::time::Instant,
    max_bytes: usize,
) -> Result<serde_json::Value, HttpRpcError>
where
    S: futures_util::Stream<Item = Result<B, E>> + Unpin,
    B: AsRef<[u8]>,
    E: std::fmt::Display,
{
    loop {
        while let Some(ev) = pop_sse_event(buf) {
            let d = ev.data.trim();
            if d.is_empty() || d == "[DONE]" {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(d)
                && v.get("id").and_then(|x| x.as_u64()) == Some(expected_id)
            {
                return Ok(v);
            }
        }
        let rem = deadline
            .checked_duration_since(tokio::time::Instant::now())
            .ok_or_else(|| {
                HttpRpcError::Transport(format!(
                    "SSE MCP timed out waiting for JSON-RPC response id={expected_id}"
                ))
            })?;
        let next = tokio::time::timeout(rem, stream.next())
            .await
            .map_err(|_| {
                HttpRpcError::Transport(format!(
                    "SSE MCP timed out waiting for JSON-RPC response id={expected_id}"
                ))
            })?;
        let Some(chunk_res) = next else {
            return Err(HttpRpcError::Transport(format!(
                "SSE MCP stream closed before JSON-RPC response id={expected_id}"
            )));
        };
        let chunk = chunk_res.map_err(|e| HttpRpcError::Transport(e.to_string()))?;
        buf.push_str(&String::from_utf8_lossy(chunk.as_ref()));
        if buf.len() > max_bytes {
            return Err(HttpRpcError::Protocol(
                "SSE MCP stream buffer exceeded max_response_bytes".into(),
            ));
        }
    }
}

async fn write_jsonrpc_line(
    stdin: &mut tokio::process::ChildStdin,
    val: &serde_json::Value,
) -> Result<(), HttpRpcError> {
    let mut line = serde_json::to_string(val)
        .map_err(|e| HttpRpcError::Protocol(format!("serialize JSON-RPC failed: {e}")))?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|e| HttpRpcError::Transport(format!("stdio write failed: {e}")))?;
    stdin
        .flush()
        .await
        .map_err(|e| HttpRpcError::Transport(format!("stdio flush failed: {e}")))?;
    Ok(())
}

async fn read_stdio_jsonrpc_id(
    reader: &mut BufReader<tokio::process::ChildStdout>,
    expected_id: u64,
    deadline: tokio::time::Instant,
    max_bytes: usize,
) -> Result<serde_json::Value, HttpRpcError> {
    let mut total_read = 0usize;
    loop {
        let rem = deadline
            .checked_duration_since(tokio::time::Instant::now())
            .ok_or_else(|| HttpRpcError::Transport("stdio MCP timed out waiting for JSON-RPC response".into()))?;
        let mut line = String::new();
        let n = tokio::time::timeout(rem, reader.read_line(&mut line))
            .await
            .map_err(|_| HttpRpcError::Transport("stdio MCP timed out waiting for JSON-RPC response".into()))?
            .map_err(|e| HttpRpcError::Transport(format!("stdio read error: {e}")))?;
        if n == 0 {
            return Err(HttpRpcError::Transport(
                "stdio MCP subprocess closed stdout before responding".into(),
            ));
        }
        total_read += n;
        if total_read > max_bytes {
            return Err(HttpRpcError::Protocol(
                "stdio MCP output exceeded max_response_bytes".into(),
            ));
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed)
            && v.get("id").and_then(|x| x.as_u64()) == Some(expected_id)
        {
            return Ok(v);
        }
    }
}
