//! Millisecond-burst Cloudflare `SessionDO` Coordinator (ADR 0019 Pareto Optimum).
//!
//! Architectural discipline:
//! - `SessionDO` NEVER awaits external LLM/MCP/sandbox network latency (zero wall-clock
//!   Duration billing traps!).
//! - Zero WebSocket state: external streaming uses uniform HTTP + SSE + opaque CMA `page` cursors.
//! - Handles only sub-millisecond coordination:
//!   1. Atomic append batch emission + `QueueOffloadTrigger` (`max_batch_size = 1`).
//!   2. Self-disarming `DO Alarm` liveness scheduling when unconsumed input or lease expiry needs recovery.

use openma_core::protocol::SessionThreadHead;
use openma_storage::{NewEventInput, ThreadKey};
use serde::{Deserialize, Serialize};

use crate::d1_adapter::{D1BatchPayload, D1ControlPlaneAdapter};

pub const DEFAULT_DO_ALARM_FALLBACK_MS: i64 = 5_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueOffloadTrigger {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub expected_epoch: u64,
    pub reason: String,
    pub enqueued_at_ms: i64,
    /// Enforces ADR 0019 `max_batch_size = 1` isolation per CF Queue compute invocation.
    pub max_batch_size: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoBurstEffects {
    pub d1_batch: Option<D1BatchPayload>,
    pub queue_trigger: Option<QueueOffloadTrigger>,
    pub next_alarm_at_ms: Option<i64>,
}

/// Pure decision for ADR 0019 `SessionDO` dormant-to-R2 full cold freeze inside `alarm()`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DoFreezeDecision {
    /// Thread is active, unsettled, has open calls, or is already fully archived (`0` hot rows).
    NotEligible,
    /// Thread is quiescent but has not yet exceeded `idle_after_ms`; arm one future alarm.
    ScheduleAlarmAt(i64),
    /// Thread exceeded `idle_after_ms`; upload `(expected_archived_seq, target_archived_seq]` to R2/S3 & GC to 0 hot rows.
    FreezeNow {
        expected_archived_seq: u64,
        target_archived_seq: u64,
    },
}

/// Millisecond-burst coordinator living inside a Cloudflare Durable Object (`SessionDO`).
#[derive(Debug, Clone)]
pub struct SessionDoCoordinator {
    pub workspace_id: String,
    pub session_id: String,
    d1: D1ControlPlaneAdapter,
}

impl SessionDoCoordinator {
    pub fn new(workspace_id: impl Into<String>, session_id: impl Into<String>) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            session_id: session_id.into(),
            d1: D1ControlPlaneAdapter::new(),
        }
    }

    /// Sub-millisecond ingress burst: emits atomic `append_user_events` D1/SQLite batch,
    /// triggers CF Queue CPU offload (`max_batch_size = 1`), and schedules `DO Alarm` fallback.
    #[allow(clippy::too_many_arguments)]
    pub fn on_user_events_ingress(
        &mut self,
        thread_id: &str,
        expected_applied_seq: u64,
        current_epoch: u64,
        events: &[NewEventInput],
        now_ms: i64,
    ) -> DoBurstEffects {
        let key = ThreadKey::new(&self.workspace_id, &self.session_id, thread_id);
        let d1_batch = self
            .d1
            .append_user_events_batch(&key, expected_applied_seq, events, now_ms);

        let queue_trigger = Some(QueueOffloadTrigger {
            workspace_id: self.workspace_id.clone(),
            session_id: self.session_id.clone(),
            thread_id: thread_id.to_string(),
            expected_epoch: current_epoch,
            reason: "user_events_ingress".to_string(),
            enqueued_at_ms: now_ms,
            max_batch_size: 1,
        });

        DoBurstEffects {
            d1_batch: Some(d1_batch),
            queue_trigger,
            next_alarm_at_ms: Some(now_ms + DEFAULT_DO_ALARM_FALLBACK_MS),
        }
    }

    /// Sub-millisecond `DO Alarm` liveness fallback: if the thread still has unconsumed input
    /// or an expired lease while idle/ready, emits a fresh Queue offload trigger so no work
    /// can ever sleep-deadlock even if a prior Queue message was lost.
    pub fn on_alarm_tick(
        &self,
        head: &SessionThreadHead,
        current_epoch: u64,
        lease_expires_at_ms: i64,
        now_ms: i64,
    ) -> DoBurstEffects {
        let needs_wake = head.phase == "idle"
            && (head.has_unconsumed_input() || head.ready_kind != "none")
            && lease_expires_at_ms <= now_ms;

        if needs_wake {
            DoBurstEffects {
                d1_batch: None,
                queue_trigger: Some(QueueOffloadTrigger {
                    workspace_id: head.workspace_id.clone(),
                    session_id: head.session_id.clone(),
                    thread_id: head.thread_id.clone(),
                    expected_epoch: current_epoch,
                    reason: "do_alarm_liveness_recovery".to_string(),
                    enqueued_at_ms: now_ms,
                    max_batch_size: 1,
                }),
                next_alarm_at_ms: Some(now_ms + DEFAULT_DO_ALARM_FALLBACK_MS),
            }
        } else if head.phase == "running" || head.phase == "waiting_tools" {
            // Re-arm alarm right after lease expiry to guarantee bounded crash recovery.
            DoBurstEffects {
                d1_batch: None,
                queue_trigger: None,
                next_alarm_at_ms: Some(lease_expires_at_ms.max(now_ms + 1_000)),
            }
        } else {
            // Quiescent (idle with zero unconsumed input OR parked Cold in `requires_action`):
            // disarm DO Alarm completely -> ZERO background DO Duration cost!
            DoBurstEffects {
                d1_batch: None,
                queue_trigger: None,
                next_alarm_at_ms: None,
            }
        }
    }

    /// Evaluates whether a quiescent `SessionDO` SQLite thread should be frozen to R2/S3
    /// (leaving 0 hot SQL rows and disarming DO alarms completely) or scheduled for one
    /// single future alarm at `updated_at_ms + idle_after_ms`.
    pub fn on_dormant_freeze_check(
        &self,
        head: &SessionThreadHead,
        idle_after_ms: i64,
        now_ms: i64,
    ) -> DoFreezeDecision {
        if idle_after_ms < 0
            || head.phase != "idle"
            || head.open_calls_count > 0
            || head.has_unconsumed_input()
            || head.applied_seq <= head.archived_seq
            || head.settled_seq != head.applied_seq
            || head.calls_settled_seq != head.applied_seq
        {
            return DoFreezeDecision::NotEligible;
        }
        let freeze_at_ms = head.updated_at_ms.saturating_add(idle_after_ms);
        if now_ms >= freeze_at_ms {
            DoFreezeDecision::FreezeNow {
                expected_archived_seq: head.archived_seq,
                target_archived_seq: head.applied_seq,
            }
        } else {
            DoFreezeDecision::ScheduleAlarmAt(freeze_at_ms)
        }
    }
}
