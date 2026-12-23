//! Open Managed Agents v2 — Runtime-Agnostic Durable `code_mode` Outer Bond.
//!
//! Decoupled from Ring 1 Core and Ring 3 Shells via EventLog (`StoragePort`) + formally
//! verified `spec/protocols/bonds/code_mode_durable.ilvm` (236 states, 6/6 mutants killed).

#![forbid(unsafe_code)]

pub mod executor;
pub mod generated;
pub mod script;

pub use executor::{
    CodeModeError, CodeModeStepOutcome, DispatchedCodeStep, DurableCodeExecutor,
    verify_code_mode_invariants,
};
pub use script::{
    CallStep, CodeModeScript, ScriptError, StepCallChannel, parse_code_mode_script,
    resolve_template,
};
