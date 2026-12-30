//! Ring 3 Rust Tokio Thread Wakeup & Lease-Aware Scheduler Port (`thread_wakeup_scheduler_v1`).
//!
//! Plugs `openma-host`'s `Doorbell` (`tokio::sync::Notify` / PubSub) + `StoragePort` directly
//! into the unified Ring 0 ILVM `thread_wakeup_scheduler_v1` state machine shared identically
//! with Cloudflare Workers (`SessionDO` + `COMPUTE_OFFLOAD`) and Vercel Serverless (`waitUntil` / Cron).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use openma_core::generated::thread_wakeup_scheduler_v1::{
    Effect, EffectOutcome, Input, LeaseView, Machine, OnViolation, ThreadWakeupScheduler, TimerState,
    WorkState,
};
use openma_core::protocol::{SessionThreadHead, SessionThreadLease};
use openma_storage::ThreadKey;
use tokio::sync::Notify;

use crate::generated::thread_wakeup_scheduler_v1_tokio::{
    DriveTokioOutcome, ThreadWakeupSchedulerAsyncPort, drive_tokio,
};

/// Projects a durable `(SessionThreadHead, SessionThreadLease)` snapshot into the unified
/// ILVM `ThreadWakeupScheduler` state so Rust Host, Cloudflare DO, and Vercel Serverless
/// execute the exact same verified scheduling transitions.
pub fn project_scheduler_machine(
    head: &SessionThreadHead,
    lease: Option<&SessionThreadLease>,
    now_ms: i64,
    timer: TimerState,
    dispatch_in_flight: bool,
) -> Machine {
    let mut m = Machine::new();
    let lease_view = match lease {
        Some(l) if l.owner_id.is_some() && l.lease_expires_at_ms > now_ms => LeaseView::Active,
        Some(l) if l.owner_id.is_some() => LeaseView::Expired,
        _ => LeaseView::Free,
    };

    let (work, effective_lease, effective_timer, effective_in_flight, archived_rank, dormant_frozen) =
        match head.phase.as_str() {
            "archived" => (WorkState::Archived, LeaseView::Free, TimerState::Disarmed, false, 1, false),
            "requires_action" => (WorkState::ParkedCalls, LeaseView::Free, TimerState::Disarmed, false, 0, false),
            "running" => (
                WorkState::RunningCommit,
                if lease_view == LeaseView::Free {
                    LeaseView::Expired
                } else {
                    lease_view
                },
                TimerState::ArmedLiveness,
                dispatch_in_flight && lease_view == LeaseView::Active,
                0,
                false,
            ),
            "frozen" => (WorkState::Quiescent, LeaseView::Free, TimerState::Disarmed, false, 0, true),
            _ => match head.ready_kind.as_str() {
                "immediate" => (
                    WorkState::ReadyImmediate,
                    lease_view,
                    TimerState::ArmedLiveness,
                    dispatch_in_flight || lease_view == LeaseView::Active,
                    0,
                    false,
                ),
                "delayed" => (
                    WorkState::ReadyDelayed,
                    lease_view,
                    TimerState::ArmedLiveness,
                    dispatch_in_flight || lease_view == LeaseView::Active,
                    0,
                    false,
                ),
                _ => (
                    WorkState::Quiescent,
                    LeaseView::Free,
                    if timer == TimerState::ArmedDormantFreeze {
                        TimerState::ArmedDormantFreeze
                    } else {
                        TimerState::Disarmed
                    },
                    false,
                    0,
                    false,
                ),
            },
        };

    m.state = ThreadWakeupScheduler {
        work,
        lease: effective_lease,
        timer: effective_timer,
        dispatch_in_flight: effective_in_flight,
        dormant_frozen,
        duplicate_dispatch_while_leased: false,
        archived_rank,
    };
    m
}

/// Thin Ring 3 Tokio Port bridging `thread_wakeup_scheduler_v1` effects to `openma-host`'s
/// `tokio::sync::Notify` controller wakeup signal, liveness timer arming, and recovery hooks.
pub struct HostWakeupSchedulerPort {
    pub key: ThreadKey,
    wakeup_notify: Arc<Notify>,
    pub dispatches_enqueued: AtomicU64,
    pub liveness_timer_armed: AtomicBool,
    pub dormant_timer_armed: AtomicBool,
    pub stranded_recoveries: AtomicU64,
    pub dormant_freezes: AtomicU64,
}

impl HostWakeupSchedulerPort {
    pub fn new(key: ThreadKey, wakeup_notify: Arc<Notify>) -> Self {
        Self {
            key,
            wakeup_notify,
            dispatches_enqueued: AtomicU64::new(0),
            liveness_timer_armed: AtomicBool::new(false),
            dormant_timer_armed: AtomicBool::new(false),
            stranded_recoveries: AtomicU64::new(0),
            dormant_freezes: AtomicU64::new(0),
        }
    }
}

impl ThreadWakeupSchedulerAsyncPort for HostWakeupSchedulerPort {
    async fn execute<'a>(
        &'a self,
        effect: Effect,
        _state: &'a ThreadWakeupScheduler,
    ) -> EffectOutcome {
        match effect {
            Effect::EnqueueDispatch => {
                self.wakeup_notify.notify_one();
                self.dispatches_enqueued.fetch_add(1, Ordering::Relaxed);
                EffectOutcome::EnqueueDispatchOk(true)
            }
            Effect::ArmLivenessTimer => {
                self.liveness_timer_armed.store(true, Ordering::Relaxed);
                self.dormant_timer_armed.store(false, Ordering::Relaxed);
                EffectOutcome::ArmLivenessTimerOk(true)
            }
            Effect::ArmDormantFreezeTimer => {
                self.dormant_timer_armed.store(true, Ordering::Relaxed);
                self.liveness_timer_armed.store(false, Ordering::Relaxed);
                EffectOutcome::ArmDormantFreezeTimerOk(true)
            }
            Effect::RecoverStrandedRunning => {
                self.stranded_recoveries.fetch_add(1, Ordering::Relaxed);
                EffectOutcome::RecoverStrandedRunningOk(true)
            }
            Effect::FreezeDormantThread => {
                self.dormant_freezes.fetch_add(1, Ordering::Relaxed);
                self.dormant_timer_armed.store(false, Ordering::Relaxed);
                EffectOutcome::FreezeDormantThreadOk(true)
            }
        }
    }
}

pub async fn drive_host_wakeup_event<P: ThreadWakeupSchedulerAsyncPort>(
    machine: &mut Machine,
    input: Input,
    port: &P,
) -> Result<DriveTokioOutcome, &'static str> {
    drive_tokio(machine, input, port, 16, OnViolation::FailFast).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn host_wakeup_scheduler_ilvm_enforces_no_duplicate_dispatch_and_recovers_stranded_running() {
        let key = ThreadKey::new("ws", "sess_1", "main");
        let notify = Arc::new(Notify::new());
        let port = HostWakeupSchedulerPort::new(key, notify);

        let mut m = Machine::new();
        // 1. User input arms liveness timer BEFORE marking ready and enqueues 1 dispatch.
        drive_host_wakeup_event(&mut m, Input::StartOnUserInput, &port)
            .await
            .expect("on_user_input");
        assert_eq!(m.state.work, WorkState::ReadyImmediate);
        assert_eq!(m.state.timer, TimerState::ArmedLiveness);
        assert!(m.state.dispatch_in_flight);
        assert_eq!(port.dispatches_enqueued.load(Ordering::Relaxed), 1);

        // 2. Worker acquires active lease -> alarm tick MUST NOT emit duplicate dispatch!
        drive_host_wakeup_event(&mut m, Input::StartOnLeaseAcquired, &port)
            .await
            .expect("on_lease_acquired");
        drive_host_wakeup_event(&mut m, Input::StartOnAlarmTick, &port)
            .await
            .expect("alarm_while_leased");
        assert_eq!(port.dispatches_enqueued.load(Ordering::Relaxed), 1);
        assert_eq!(m.state.timer, TimerState::ArmedLiveness);

        // 3. Worker enters RunningCommit -> alarm tick NEVER disarms liveness timer!
        drive_host_wakeup_event(&mut m, Input::StartOnBeginCommit, &port)
            .await
            .expect("on_begin_commit");
        drive_host_wakeup_event(&mut m, Input::StartOnAlarmTick, &port)
            .await
            .expect("alarm_while_committing");
        assert_eq!(m.state.work, WorkState::RunningCommit);
        assert_eq!(m.state.timer, TimerState::ArmedLiveness);
        assert_eq!(port.dispatches_enqueued.load(Ordering::Relaxed), 1);

        // 4. Worker crashes mid-commit and lease expires -> alarm recovers stranded RunningCommit and dispatches!
        drive_host_wakeup_event(&mut m, Input::StartOnLeaseExpired, &port)
            .await
            .expect("on_lease_expired");
        drive_host_wakeup_event(&mut m, Input::StartOnAlarmTick, &port)
            .await
            .expect("alarm_recovers_stranded");
        assert_eq!(m.state.work, WorkState::ReadyImmediate);
        assert_eq!(port.stranded_recoveries.load(Ordering::Relaxed), 1);
        assert_eq!(port.dispatches_enqueued.load(Ordering::Relaxed), 2);
        assert!(m.state.dispatch_in_flight);
    }
}
