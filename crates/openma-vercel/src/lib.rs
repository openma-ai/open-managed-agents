//! Open Managed Agents v2 — Vercel Serverless Function Ring 3 Runtime Shell.
//!
//! Stateless peer of `openma-host` and `openma-worker-cf`: depends ONLY on `openma-core`
//! and `openma-storage`, running single-shot POMDP steps & Cold Hibernation per invocation.

#![forbid(unsafe_code)]

pub mod handler;
pub mod router;

pub use handler::{
    CronTickReport, EchoOrCallProposer, StatelessStepProposer, VercelHandlerError,
    VercelStatelessStepHandler,
};
pub use router::{VercelAppState, build_vercel_router};
