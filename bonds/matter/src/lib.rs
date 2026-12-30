//! Open Managed Agents v2 — Lightweight Channel Bond (OpenMatter).
//!
//! Direct EventLog ingress/egress over 1 private binding table (`matter_channel_bindings`)
//! and isomorphic `agent.custom_tool_use` / `user.custom_tool_result` wakeups.

#![forbid(unsafe_code)]

pub mod bridge;
pub mod contract;
pub mod generated;
pub mod store;

pub use bridge::{InboundOutcome, MatterBridgeError, MatterChannelBridge, MatterPlatformClient};
pub use contract::{
    InboundMatterMessage, MATTER_BOND_TABLES, MatterChannelBinding, OutboundDeliveryResult,
    render_matter_bond_ddl,
};
pub use store::{MatterChannelStore, MatterStoreError, SqlxSqliteMatterStore};
