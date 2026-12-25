//! Open Managed Agents v2 — Cloudflare Workers Ring 3 Runtime Shell (`wasm32`-clean).
//!
//! Implements the ADR 0019 Cloudflare Pareto Optimum (pure HTTP + SSE + opaque `page` cursors,
//! zero WebSocket):
//! - Millisecond-burst `SessionDoCoordinator` (D1 ingress batching + `DO Alarm` liveness)
//! - Stateless `CfQueueComputeOffload` (`max_batch_size = 1` CPU-only POMDP step reducer)
//! - Atomic `D1ControlPlaneAdapter` (all 6 lock-free CAS primitives via `env.d1("DB").batch()`)

#![forbid(unsafe_code)]

pub mod d1_adapter;
pub mod queue_offload;
pub mod session_do;

pub use d1_adapter::{D1BatchPayload, D1ControlPlaneAdapter};
pub use queue_offload::{CfQueueComputeOffload, QueueOffloadEnvelope, QueueOffloadOutcome};
pub use session_do::{
    DEFAULT_DO_ALARM_FALLBACK_MS, DoBurstEffects, DoFreezeDecision, QueueOffloadTrigger,
    SessionDoCoordinator,
};
