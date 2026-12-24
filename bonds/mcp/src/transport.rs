//! Outbound MCP transport port (`tools/list` & `tools/call`) + built-in demo transport.

use async_trait::async_trait;
use openma_core::pomdp::ToolHintProfile;

use crate::contract::McpToolDefinition;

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
