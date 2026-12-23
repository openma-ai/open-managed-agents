//! Millisecond-burst Cloudflare `SessionDO` Coordinator (ADR 0019 Pareto Optimum).
//!
//! Architectural discipline:
//! - `SessionDO` NEVER awaits external LLM/MCP/sandbox network latency (zero wall-clock
//!   Duration billing traps!).
//! - It handles only sub-millisecond coordination:
//!   1. WebSocket Hibernation subscriber watermarks & delta fanout frames.
//!   2. Atomic append batch emission + `QueueOffloadTrigger` (`max_batch_size = 1`).
//!   3. `DO Alarm` liveness scheduling when unconsumed input or lease expiry needs recovery.

use std::collections::BTreeMap;

use openma_core::protocol::{SessionEventRecord, SessionThreadHead, SessionWatermarkVector};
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WsFanoutFrame {
    pub subscriber_id: String,
    pub events: Vec<SessionEventRecord>,
    pub next_watermarks: SessionWatermarkVector,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoBurstEffects {
    pub d1_batch: Option<D1BatchPayload>,
    pub queue_trigger: Option<QueueOffloadTrigger>,
    pub next_alarm_at_ms: Option<i64>,
    pub ws_frames: Vec<WsFanoutFrame>,
}

/// Millisecond-burst coordinator living inside a Cloudflare Durable Object (`SessionDO`).
#[derive(Debug, Clone)]
pub struct SessionDoCoordinator {
    pub workspace_id: String,
    pub session_id: String,
    hibernated_ws_watermarks: BTreeMap<String, SessionWatermarkVector>,
    d1: D1ControlPlaneAdapter,
}

impl SessionDoCoordinator {
    pub fn new(workspace_id: impl Into<String>, session_id: impl Into<String>) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            session_id: session_id.into(),
            hibernated_ws_watermarks: BTreeMap::new(),
            d1: D1ControlPlaneAdapter::new(),
        }
    }

    /// Registers or refreshes a hibernated WebSocket client's per-thread watermark vector.
    pub fn register_ws_subscriber(
        &mut self,
        subscriber_id: impl Into<String>,
        watermarks: SessionWatermarkVector,
    ) {
        self.hibernated_ws_watermarks
            .insert(subscriber_id.into(), watermarks);
    }

    pub fn unregister_ws_subscriber(&mut self, subscriber_id: &str) {
        self.hibernated_ws_watermarks.remove(subscriber_id);
    }

    pub fn subscriber_count(&self) -> usize {
        self.hibernated_ws_watermarks.len()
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

        let committed_preview: Vec<SessionEventRecord> = events
            .iter()
            .enumerate()
            .map(|(i, ev)| SessionEventRecord {
                workspace_id: self.workspace_id.clone(),
                session_id: self.session_id.clone(),
                thread_id: thread_id.to_string(),
                thread_seq: expected_applied_seq + (i as u64) + 1,
                event_id: ev.event_id.clone(),
                event_type: ev.event_type.clone(),
                dedupe_key: ev.dedupe_key.clone(),
                payload: ev.payload.clone(),
                created_at_ms: ev.created_at_ms,
            })
            .collect();

        let ws_frames = self.fanout_events(&committed_preview);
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
            ws_frames,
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
                ws_frames: Vec::new(),
            }
        } else if head.phase == "running" || head.phase == "waiting_tools" {
            // Re-arm alarm right after lease expiry to guarantee bounded crash recovery.
            DoBurstEffects {
                d1_batch: None,
                queue_trigger: None,
                next_alarm_at_ms: Some(lease_expires_at_ms.max(now_ms + 1_000)),
                ws_frames: Vec::new(),
            }
        } else {
            // Quiescent (idle with zero unconsumed input OR parked Cold in `requires_action`):
            // disarm DO Alarm completely -> ZERO background DO Duration cost!
            DoBurstEffects {
                d1_batch: None,
                queue_trigger: None,
                next_alarm_at_ms: None,
                ws_frames: Vec::new(),
            }
        }
    }

    /// Computes delta frames strictly beyond each hibernated WebSocket's per-thread watermark
    /// vector (never using physical `pk`), advancing each subscriber's watermarks monotonically.
    pub fn fanout_events(&mut self, events: &[SessionEventRecord]) -> Vec<WsFanoutFrame> {
        let mut frames = Vec::new();
        for (sub_id, wm) in &mut self.hibernated_ws_watermarks {
            let mut delta = Vec::new();
            for ev in events {
                if ev.thread_seq > wm.seq_for(&ev.thread_id) {
                    delta.push(ev.clone());
                }
            }
            if !delta.is_empty() {
                for ev in &delta {
                    let _ = wm.advance(&ev.thread_id, ev.thread_seq);
                }
                frames.push(WsFanoutFrame {
                    subscriber_id: sub_id.clone(),
                    events: delta,
                    next_watermarks: wm.clone(),
                });
            }
        }
        frames
    }
}
