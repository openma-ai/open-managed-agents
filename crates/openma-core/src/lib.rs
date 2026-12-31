//! Pure Sans-I/O kernel for Open Managed Agents v2.
//!
//! Architectural invariants enforced by `scripts/check-v2.mjs`:
//! - `#![forbid(unsafe_code)]`
//! - Zero I/O, network, filesystem, wall-clock, RNG, or async runtime dependencies.
//! - Must compile cleanly for `wasm32-unknown-unknown`.

#![forbid(unsafe_code)]

pub mod acp_harness;
pub mod bonds;
pub mod dreams;
pub mod egress;
pub mod egress_gateway;
pub mod env_layers;
pub mod generated;
pub mod llm;
pub mod metering;
pub mod pomdp;
pub mod protocol;
pub mod schema;
pub mod tools;
pub mod tunnels;
pub mod vault;
pub mod workflows;
