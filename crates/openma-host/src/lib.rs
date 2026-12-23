//! Open Managed Agents v2 Host library (`axum` HTTP/SSE control plane, pluggable Rust Auth Shell,
//! outer HTTP Idempotency, volatile Pub/Sub doorbell, local Environment Bond with ILVM RV,
//! `pi`-style ModelPort, and Brain POMDP execution loop).

#![forbid(unsafe_code)]

pub mod api;
pub mod auth;
pub mod brain;
pub mod doorbell;
pub mod env_bond_local;
pub mod idempotency;
pub mod model_port;
