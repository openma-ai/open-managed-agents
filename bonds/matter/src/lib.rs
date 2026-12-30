//! Open Managed Agents v2 — OpenMatter Outer Bond (Reactive Channels + Proactive Deployments).
//!
//! Direct EventLog ingress/egress over 3 private tables (`matter_channel_bindings`,
//! `matter_deployments`, `matter_deployment_runs`) — strictly outside the 16+2 Pure Kernel:
//! - Reactive Channel Bridge (`matter_channel_bridge_v1`, `INV-S27`, `INV-L27`)
//! - Proactive Autonomous Deployments & Runs (`matter_deployment_v1`, `INV-S31`, `INV-L31`)

#![forbid(unsafe_code)]

pub mod bridge;
pub mod contract;
pub mod cron;
pub mod deployment;
pub mod generated;
pub mod store;

pub use bridge::{InboundOutcome, MatterBridgeError, MatterChannelBridge, MatterPlatformClient};
pub use contract::{
    InboundMatterMessage, MATTER_BOND_TABLES, MatterChannelBinding, MatterDeploymentChannelBinding,
    MatterDeploymentErrorDetail, MatterDeploymentPausedReason, MatterDeploymentRecord,
    MatterDeploymentRunError, MatterDeploymentRunRecord, MatterDeploymentSchedule,
    MatterDeploymentStatus, MatterDeploymentTriggerContext, OutboundDeliveryResult,
    render_matter_bond_ddl,
};
pub use cron::{PlannedCronSchedule, parse_cron, parse_timezone_offset_mins, plan_cron_schedule};
pub use deployment::{
    AgentRefInput, CreateMatterDeploymentInput, ListDeploymentRunsFilter, ListDeploymentsFilter,
    MatterDeploymentError, MatterDeploymentService, ScheduleInput, TickDeploymentsOutcome,
    UpdateMatterDeploymentInput, check_deployment_invariants, deployment_to_wire_json,
    run_to_wire_json,
};
pub use store::{
    BondsTableMatterStore, MATTER_CHANNEL_BOND_KIND, MATTER_DEPLOYMENT_BOND_KIND,
    MATTER_DEPLOYMENT_RUN_BOND_KIND, MatterChannelStore, MatterDeploymentStore, MatterStore,
    MatterStoreError, SqlxSqliteMatterStore,
};
