//! Open Managed Agents v2 Host library (`axum` HTTP/SSE control plane, pluggable Rust Auth Shell,
//! outer HTTP Idempotency, and volatile in-process Pub/Sub doorbell).

#![forbid(unsafe_code)]

pub mod api;
pub mod auth;
pub mod doorbell;
pub mod idempotency;
