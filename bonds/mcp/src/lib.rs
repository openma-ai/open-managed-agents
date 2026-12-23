//! Open Managed Agents v2 — Independent Outer MCP Bond (`bonds/mcp`).
//!
//! Lives strictly outside the Ring 1–3 kernel (`crates/`). Owns its own `.ilvm`-generated
//! discovery FSM (`generated/mcp_bond_discovery_v1`), 3 private DDL tables (`contract`),
//! SQLx store (`store`), outbound transport (`transport`), and EventLog-decoupled `McpBondWorker`
//! (`worker`). Communicates with `openma-host` exclusively via the `StoragePort` EventLog
//! (`agent.mcp_tool_use` -> `session.mcp_delivered` -> `user.mcp_tool_result`).

#![forbid(unsafe_code)]

pub mod contract;
pub mod generated;
pub mod store;
pub mod transport;
pub mod worker;

pub use contract::{
    DEFAULT_CONNECTION_COOLDOWN_MS, DEFAULT_WARMUP_GRACE_WINDOW_MS, MCP_BOND_CORE_TABLES,
    McpCatalogSummaryEntry, McpDiscoveryState, McpPrefixWindow, McpToolDefinition,
    build_compact_catalog_index, render_mcp_bond_ddl, search_mcp_tools,
};
pub use store::{McpBondError, McpBondStore, SqlxSqliteMcpBondStore};
pub use transport::{DemoMcpTransport, McpCallOutcome, McpListOutcome, McpTransport};
pub use worker::{McpBondWorker, McpEventSink, McpWorkerConfig};
