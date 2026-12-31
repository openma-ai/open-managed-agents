//! Open Managed Agents v2 Host library (Ring 3 runtime shell):
//! `axum` HTTP/SSE control plane, pluggable Rust Auth Shell, outer HTTP Idempotency,
//! volatile Pub/Sub doorbell, narrow Bond ports (`ports`), composition-root Bond adapters
//! (`bond_adapters`), `pi`-style ModelPort, and closed-loop `EpisodeController`.

#![forbid(unsafe_code)]

pub mod admission;
pub mod api;
pub mod auth;
pub mod blob_s3;
pub mod bond_adapters;
pub mod cold_offload_driver;
pub mod controller;
pub mod doorbell;
pub mod egress_gateway;
pub mod egress_proxy;
pub mod env_bond_server;
pub mod episode_driver;
pub mod generated;
pub mod idempotency;
pub mod model_port;
pub mod ports;
pub mod vault;
pub mod wakeup_scheduler;
