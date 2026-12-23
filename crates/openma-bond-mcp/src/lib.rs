//! Open Managed Agents v2 — Independent Outer MCP Bond Component.
//!
//! Decoupled from `openma-host` and `BrainRunner`: communicates exclusively through
//! the durable `StoragePort` EventLog (`agent.mcp_tool_use` -> `session.mcp_delivered`
//! -> `user.mcp_tool_result`) and the 3 private MCP Bond tables (`thread_mcp_states`,
//! `mcp_tool_schemas`, `mcp_leases`). Runs identically co-located in a single process
//! (`--role=all`) or as an isolated microservice/self-hosted worker (`--role=mcp-bond`).

#![forbid(unsafe_code)]

pub mod store;
pub mod transport;
pub mod worker;

pub use store::{McpBondError, McpBondStore, SqlxSqliteMcpBondStore};
pub use transport::{DemoMcpTransport, McpCallOutcome, McpListOutcome, McpTransport};
pub use worker::{McpBondWorker, McpEventSink, McpWorkerConfig};
