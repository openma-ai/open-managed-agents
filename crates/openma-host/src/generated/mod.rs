//! Zero-drift Ring 3 Rust Tokio async runtime adapters compiled directly from `spec/protocols/kernel/*.ilvm`
//! (`ilvm build --emit rust --adapter tokio --adapter-only --core-import openma_core::generated::*`).
//! Do NOT edit files in this directory manually; regenerate via `ilvm build`.

pub mod cold_offload_pipeline_v1_tokio;
pub mod episode_step_v1_tokio;
pub mod outcome_evaluation_v1_tokio;
pub mod subagent_delegation_v1_tokio;
