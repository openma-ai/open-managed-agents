//! Pure Sans-I/O Official CMA `workflow_runs` Entity & ILVM Online RV (`INV-S20`, `INV-L18`).
//!
//! Covers Open Issue #400:
//! - Full lifecycle: `queued -> running -> (completed | failed | cancelled)`
//! - Unread-result auto-wake semantics: settling a session-bound `workflow_run` emits at most
//!   one idempotent `user.workflow_run_result` event (`dedupe_key = "wfr_result:{run_id}"`) to
//!   wake a new turn on the parent session, enforced by Z3-proved `workflow_run_v1::Machine`.
//! - 100% `#![forbid(unsafe_code)]`, zero I/O, `wasm32`-clean.

use serde::{Deserialize, Serialize};

use crate::generated::workflow_run_v1 as wfr;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowRunStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl WorkflowRunStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "queued" => Ok(Self::Queued),
            "running" => Ok(Self::Running),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            "cancelled" | "canceled" => Ok(Self::Cancelled),
            other => Err(format!(
                "invalid workflow_run status `{other}` (expected queued|running|completed|failed|cancelled)"
            )),
        }
    }

    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

/// First-class CMA `workflow_run` (`wfr_*`) entity stored cleanly outside the 16+2 kernel tables
/// (`bonds.kind = "workflow_run"`, `endpoint = workflow_id`), preserving 4-dialect parity (`INV-S5`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowRunRecord {
    pub id: String,
    #[serde(rename = "type")]
    pub record_type: String,
    pub workspace_id: String,
    pub workflow_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub status: WorkflowRunStatus,
    pub dispatched: bool,
    pub result_unread: bool,
    pub wakes_emitted: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wake_event_id: Option<String>,
    #[serde(default)]
    pub input: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub metadata: serde_json::Value,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled_at_ms: Option<i64>,
}

/// Canonical idempotency dedupe key for the wake event injected into a bound parent session.
pub fn workflow_run_wake_dedupe_key(run_id: &str) -> String {
    format!("wfr_result:{run_id}")
}

/// Projects a `WorkflowRunRecord` into the Z3-proved `workflow_run_v1::WorkflowRun` state and
/// verifies every Ring 0 safety invariant (`INV-S20`) via the compiled ILVM checker.
pub fn check_workflow_run_invariants(rec: &WorkflowRunRecord) -> Result<(), String> {
    let status = match rec.status {
        WorkflowRunStatus::Queued => wfr::RunStatus::Queued,
        WorkflowRunStatus::Running => wfr::RunStatus::Running,
        WorkflowRunStatus::Completed => wfr::RunStatus::Completed,
        WorkflowRunStatus::Failed => wfr::RunStatus::Failed,
        WorkflowRunStatus::Cancelled => wfr::RunStatus::Cancelled,
    };
    let terminal_rank = if rec.status.is_terminal() { 1 } else { 0 };
    let result_delivery = if terminal_rank == 0 {
        wfr::ResultDelivery::Pending
    } else if rec.result_unread {
        wfr::ResultDelivery::Unread
    } else {
        wfr::ResultDelivery::Delivered
    };
    let state = wfr::WorkflowRun {
        status,
        session_bound: rec.session_id.is_some(),
        dispatched: rec.dispatched,
        result_delivery,
        terminal_rank,
        wakes_emitted: rec.wakes_emitted,
        ambiguous_op: false,
        saw_ambiguous: false,
        reconciled_any: false,
    };
    wfr::check_state_invariants(&state)
        .map_err(|(id, desc)| format!("INV-S20 violation [{id}]: {desc}"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum WorkflowRunTransition {
    Start,
    Complete {
        output: serde_json::Value,
    },
    Fail {
        error: String,
    },
    Cancel,
    MarkResultDelivered {
        #[serde(default)]
        wake_event_id: Option<String>,
    },
}

/// Applies a state transition to `WorkflowRunRecord` and verifies the resulting state against
/// the Z3-proved `workflow_run_v1` ILVM invariants (`INV-S20`).
pub fn apply_workflow_run_transition(
    rec: &mut WorkflowRunRecord,
    action: WorkflowRunTransition,
    now_ms: i64,
) -> Result<(), String> {
    match action {
        WorkflowRunTransition::Start => {
            if rec.status != WorkflowRunStatus::Queued {
                return Err(format!(
                    "cannot start workflow_run from status `{}`",
                    rec.status.as_str()
                ));
            }
            rec.status = WorkflowRunStatus::Running;
            rec.dispatched = true;
            rec.updated_at_ms = now_ms;
        }
        WorkflowRunTransition::Complete { output } => {
            if rec.status.is_terminal() {
                return Err(format!(
                    "workflow_run is already terminal (`{}`)",
                    rec.status.as_str()
                ));
            }
            rec.dispatched = true;
            rec.status = WorkflowRunStatus::Completed;
            rec.output = Some(output);
            rec.error = None;
            rec.result_unread = true;
            rec.completed_at_ms = Some(now_ms);
            rec.updated_at_ms = now_ms;
        }
        WorkflowRunTransition::Fail { error } => {
            if rec.status.is_terminal() {
                return Err(format!(
                    "workflow_run is already terminal (`{}`)",
                    rec.status.as_str()
                ));
            }
            rec.status = WorkflowRunStatus::Failed;
            rec.error = Some(error);
            rec.result_unread = true;
            rec.completed_at_ms = Some(now_ms);
            rec.updated_at_ms = now_ms;
        }
        WorkflowRunTransition::Cancel => {
            if rec.status == WorkflowRunStatus::Cancelled {
                return Ok(()); // idempotent cancel
            }
            if rec.status.is_terminal() {
                return Err(format!(
                    "cannot cancel terminal workflow_run (`{}`)",
                    rec.status.as_str()
                ));
            }
            rec.status = WorkflowRunStatus::Cancelled;
            rec.result_unread = true;
            rec.cancelled_at_ms = Some(now_ms);
            rec.updated_at_ms = now_ms;
        }
        WorkflowRunTransition::MarkResultDelivered { wake_event_id } => {
            if !rec.status.is_terminal() {
                return Err("cannot deliver result before workflow_run settles".to_string());
            }
            if !rec.result_unread {
                return Ok(()); // idempotent delivery (enforces wakes_emitted <= 1!)
            }
            if rec.session_id.is_some() {
                if rec.wakes_emitted >= 1 {
                    return Err("INV-S20: workflow_run wake already emitted".to_string());
                }
                rec.wakes_emitted = 1;
                rec.wake_event_id = wake_event_id;
            }
            rec.result_unread = false;
            rec.updated_at_ms = now_ms;
        }
    }
    check_workflow_run_invariants(rec)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workflow_run_ilvm_anti_vacuity_catches_double_wake_and_undispatched_complete() {
        // 1. Undispatched Completed MUST fail INV_WFR_COMPLETED_REQUIRES_DISPATCH
        let mut bad_undisp = wfr::WorkflowRun::initial();
        bad_undisp.status = wfr::RunStatus::Completed;
        bad_undisp.terminal_rank = 1;
        bad_undisp.dispatched = false;
        bad_undisp.result_delivery = wfr::ResultDelivery::Unread;
        assert_eq!(
            wfr::check_state_invariants(&bad_undisp).unwrap_err().0,
            "INV_WFR_COMPLETED_REQUIRES_DISPATCH"
        );

        // 2. Double wake (`wakes_emitted = 2`) MUST fail INV_WFR_EXACTLY_ONCE_WAKE
        let mut bad_wake = wfr::WorkflowRun::initial();
        bad_wake.status = wfr::RunStatus::Completed;
        bad_wake.dispatched = true;
        bad_wake.terminal_rank = 1;
        bad_wake.session_bound = true;
        bad_wake.result_delivery = wfr::ResultDelivery::Delivered;
        bad_wake.wakes_emitted = 2;
        assert_eq!(
            wfr::check_state_invariants(&bad_wake).unwrap_err().0,
            "INV_WFR_EXACTLY_ONCE_WAKE"
        );

        // 3. End-to-end record transition cycle enforces exact-once wake and absorbing terminal
        let mut rec = WorkflowRunRecord {
            id: "wfr_1".into(),
            record_type: "workflow_run".into(),
            workspace_id: "ws_1".into(),
            workflow_id: "wf_deploy".into(),
            session_id: Some("sess_1".into()),
            thread_id: Some("main".into()),
            status: WorkflowRunStatus::Queued,
            dispatched: false,
            result_unread: false,
            wakes_emitted: 0,
            wake_event_id: None,
            input: serde_json::json!({ "env": "staging" }),
            output: None,
            error: None,
            metadata: serde_json::json!({}),
            created_at_ms: 100,
            updated_at_ms: 100,
            completed_at_ms: None,
            cancelled_at_ms: None,
        };
        check_workflow_run_invariants(&rec).unwrap();
        apply_workflow_run_transition(&mut rec, WorkflowRunTransition::Start, 200).unwrap();
        apply_workflow_run_transition(
            &mut rec,
            WorkflowRunTransition::Complete {
                output: serde_json::json!({ "ok": true }),
            },
            300,
        )
        .unwrap();
        assert!(rec.result_unread);
        apply_workflow_run_transition(
            &mut rec,
            WorkflowRunTransition::MarkResultDelivered {
                wake_event_id: Some("ev_wfr_1".into()),
            },
            301,
        )
        .unwrap();
        assert!(!rec.result_unread);
        assert_eq!(rec.wakes_emitted, 1);
        // Second delivery is a strict idempotent no-op (wakes_emitted stays 1!)
        apply_workflow_run_transition(
            &mut rec,
            WorkflowRunTransition::MarkResultDelivered {
                wake_event_id: Some("ev_wfr_2".into()),
            },
            302,
        )
        .unwrap();
        assert_eq!(rec.wakes_emitted, 1);
        // Terminal run cannot be cancelled or restarted!
        assert!(apply_workflow_run_transition(&mut rec, WorkflowRunTransition::Cancel, 400).is_err());
        assert!(apply_workflow_run_transition(&mut rec, WorkflowRunTransition::Start, 400).is_err());
    }
}
