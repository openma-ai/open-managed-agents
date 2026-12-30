//! Outer-Ring ACP Client / Sandbox Harness Bond (`openma-bond-acp-harness`).
//!
//! Strictly decoupled from:
//! - `bonds/acp-bridge` (Inbound ACP Server for IDE clients) — zero lateral coupling (`AX-5`),
//! - `crates/openma-host` (Ring 3 Controller) — integrated solely via narrow `AcpHarnessPort` (`AX-6`),
//! - concrete process/sandbox transports — abstracted behind `AcpProcessSpawner` & `AcpWorkspacePort`.

#![forbid(unsafe_code)]

pub mod generated;
pub mod runner;
pub mod spawner;
pub mod workspace;

pub use runner::{
    AcpHarnessRunnerService, AcpHarnessStreamEvent, AcpHarnessTurnOutput, AcpHarnessTurnRequest,
    AcpRecordedToolCall, AcpShieldDenial, AcpTurnUsage,
};
pub use spawner::{AcpChildReaper, AcpProcessSpawner, AcpSpawnRequest, LocalProcessSpawner, SpawnedAcpChild};
pub use workspace::{AcpWorkspacePort, LocalWorkspacePort};
