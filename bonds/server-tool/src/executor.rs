//! Shielded Server Tool Bond executor (`web_fetch`, `web_search`).
//!
//! Speaks `openma_core::bonds::{ServerToolRequest, ServerToolResponse}` strictly outside
//! Ring 1 Core and sandboxes.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use openma_core::bonds::{ServerToolRequest, ServerToolResponse};
use serde::{Deserialize, Serialize};

use crate::extract::extract_html_to_markdown;
use crate::policy::{ServerToolPolicy, check_ip_allowed, validate_url_static};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchResultItem {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

#[async_trait]
pub trait SearchBackend: Send + Sync {
    async fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchResultItem>, String>;
}

/// Default offline-safe search backend when no external search API key is configured.
#[derive(Debug, Default)]
pub struct UnconfiguredSearchBackend;

#[async_trait]
impl SearchBackend for UnconfiguredSearchBackend {
    async fn search(&self, _query: &str, _limit: usize) -> Result<Vec<SearchResultItem>, String> {
        Err("no search provider configured on ServerToolBond".to_string())
    }
}

pub struct ServerToolExecutor {
    http: reqwest::Client,
    policy: ServerToolPolicy,
    search_backend: Arc<dyn SearchBackend>,
}

impl ServerToolExecutor {
    pub fn new(policy: ServerToolPolicy, search_backend: Arc<dyn SearchBackend>) -> Self {
        // Disable automatic redirects so every redirect hop can never pivot into internal IPs.
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("openma-v2-server-tool-bond/2.0")
            .build()
            .expect("build reqwest client");
        Self {
            http,
            policy,
            search_backend,
        }
    }

    pub async fn execute(&self, req: &ServerToolRequest) -> ServerToolResponse {
        match req.tool_name.as_str() {
            "web_fetch" => self.execute_web_fetch(req).await,
            "web_search" => self.execute_web_search(req).await,
            other => ServerToolResponse::Denied {
                reason: format!("unknown server tool `{other}`"),
            },
        }
    }

    async fn execute_web_fetch(&self, req: &ServerToolRequest) -> ServerToolResponse {
        let Some(url_str) = req.input.get("url").and_then(|v| v.as_str()) else {
            return ServerToolResponse::Failed {
                message: "missing required string field `url`".to_string(),
                retryable: false,
            };
        };

        let parsed = match validate_url_static(url_str, &req.allowed_hosts, &self.policy) {
            Ok(p) => p,
            Err(reason) => return ServerToolResponse::Denied { reason },
        };

        // Resolve DNS and check EVERY address before connecting (anti-DNS-rebinding SSRF shield).
        let addrs = match tokio::net::lookup_host((parsed.host.as_str(), parsed.port)).await {
            Ok(iter) => iter.collect::<Vec<_>>(),
            Err(e) => {
                return ServerToolResponse::Failed {
                    message: format!("DNS lookup failed for `{}`: {e}", parsed.host),
                    retryable: true,
                };
            }
        };
        if addrs.is_empty() {
            return ServerToolResponse::Failed {
                message: format!("DNS resolved zero addresses for `{}`", parsed.host),
                retryable: true,
            };
        }
        for sa in &addrs {
            if let Err(reason) = check_ip_allowed(sa.ip(), &self.policy) {
                return ServerToolResponse::Denied { reason };
            }
        }

        let timeout_ms = req
            .input
            .get("timeout_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(self.policy.default_timeout_ms)
            .clamp(50, 30_000);

        let resp = match tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            self.http.get(&parsed.raw).send(),
        )
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                return ServerToolResponse::Failed {
                    message: format!("HTTP fetch failed: {e}"),
                    retryable: true,
                };
            }
            Err(_) => {
                return ServerToolResponse::Ambiguous {
                    reason: format!("web_fetch timed out after {timeout_ms}ms"),
                };
            }
        };

        let status = resp.status();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("text/plain")
            .to_string();

        if status.is_redirection() {
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            return ServerToolResponse::Denied {
                reason: format!("redirect ({status} -> `{loc}`) blocked by SSRF shield"),
            };
        }

        let bytes = match tokio::time::timeout(Duration::from_millis(timeout_ms), resp.bytes()).await
        {
            Ok(Ok(b)) => b,
            Ok(Err(e)) => {
                return ServerToolResponse::Failed {
                    message: format!("failed to read body: {e}"),
                    retryable: true,
                };
            }
            Err(_) => {
                return ServerToolResponse::Ambiguous {
                    reason: format!("body read timed out after {timeout_ms}ms"),
                };
            }
        };

        let raw_text = String::from_utf8_lossy(&bytes).to_string();
        let (markdown, truncated) = if content_type.contains("html") {
            extract_html_to_markdown(&raw_text, self.policy.max_response_bytes)
        } else if raw_text.len() > self.policy.max_response_bytes {
            let mut end = self.policy.max_response_bytes;
            while end > 0 && !raw_text.is_char_boundary(end) {
                end -= 1;
            }
            (raw_text[..end].to_string(), true)
        } else {
            (raw_text, false)
        };

        let mut metadata = BTreeMap::new();
        metadata.insert("http_status".to_string(), status.as_u16().to_string());
        metadata.insert("content_type".to_string(), content_type);
        metadata.insert("untrusted_external_data".to_string(), "true".to_string());

        ServerToolResponse::Ok {
            output: serde_json::json!({
                "url": parsed.raw,
                "status": status.as_u16(),
                "content_markdown": markdown,
                "truncated": truncated,
            }),
            metadata,
        }
    }

    async fn execute_web_search(&self, req: &ServerToolRequest) -> ServerToolResponse {
        let Some(query) = req.input.get("query").and_then(|v| v.as_str()) else {
            return ServerToolResponse::Failed {
                message: "missing required string field `query`".to_string(),
                retryable: false,
            };
        };
        let limit = req
            .input
            .get("limit")
            .and_then(|v| v.as_u64())
            .unwrap_or(5)
            .clamp(1, 20) as usize;

        match self.search_backend.search(query, limit).await {
            Ok(items) => {
                // Filter results against `allowed_hosts` when configured so disallowed domains never leak.
                let filtered: Vec<SearchResultItem> = items
                    .into_iter()
                    .filter(|item| {
                        req.allowed_hosts.is_empty()
                            || validate_url_static(&item.url, &req.allowed_hosts, &self.policy)
                                .is_ok()
                    })
                    .take(limit)
                    .collect();
                let mut metadata = BTreeMap::new();
                metadata.insert("untrusted_external_data".to_string(), "true".to_string());
                metadata.insert("result_count".to_string(), filtered.len().to_string());
                ServerToolResponse::Ok {
                    output: serde_json::json!({
                        "query": query,
                        "results": filtered,
                    }),
                    metadata,
                }
            }
            Err(message) => ServerToolResponse::Failed {
                message,
                retryable: true,
            },
        }
    }
}
