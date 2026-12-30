//! Outer-ring Agent Client Protocol (ACP 2.0 / v1) stdio bridge for Open Managed Agents v2.
//!
//! Translates standard ACP JSON-RPC 2.0 NDJSON over `stdin`/`stdout` into OpenMA v2's uniform
//! HTTP + SSE protocol, allowing Martty, Zed, T3 Code, and JetBrains to drive either:
//! - an embedded single-binary local SQLite `openma-host --role acp`, or
//! - any remote OpenMA v2 deployment (self-hosted, Cloudflare Workers, or Vercel Production).

#![forbid(unsafe_code)]

pub mod client;
pub mod generated;
pub mod protocol;
pub mod server;

pub use server::{AcpBridgeConfig, run_acp_bridge, run_stdio_acp_bridge};
